/**
 * Bun.build (esbuild charset=ascii) rewrites non-ASCII as `\uXXXX` / `\xNN`.
 * That is equivalent inside normal JS strings, but `String.raw` treats those
 * escapes as literal characters — `1ª Serie` becomes `1\u00AA Serie`.
 *
 * Restore escapes that the bundler introduced. Sequences already present in
 * the original sources are left alone so intentional `String.raw\`\\u00AA\``
 * stays six characters.
 */
const JS_ASCII_ESCAPE = /\\u\{[0-9a-fA-F]+\}|\\u[0-9a-fA-F]{4}|\\x[0-9a-fA-F]{2}/g;

function decodeJsAsciiEscape(escape: string): string {
  if (escape.startsWith("\\u{")) {
    return String.fromCodePoint(Number.parseInt(escape.slice(3, -1), 16));
  }
  if (escape.startsWith("\\u")) {
    return String.fromCharCode(Number.parseInt(escape.slice(2), 16));
  }
  return String.fromCharCode(Number.parseInt(escape.slice(2), 16));
}

export function restoreBundlerAsciiEscapes(bundled: string, originalSources: string[]): string {
  const keep = new Set<string>();
  for (const source of originalSources) {
    for (const match of source.matchAll(JS_ASCII_ESCAPE)) {
      keep.add(match[0]);
    }
  }
  return bundled.replace(JS_ASCII_ESCAPE, (escape) => (
    keep.has(escape) ? escape : decodeJsAsciiEscape(escape)
  ));
}
