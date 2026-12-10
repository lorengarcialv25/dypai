/**
 * Fuente única de verdad del CONTRATO `ctx`, compartido por el sandbox vm
 * (core/sandbox.ts → wrapUserCode) y el harness de CF (cf-functions/harness.ts).
 *
 * El vm llama `await main(data, ctx)` con `ctx` = exactamente estas claves
 * (core/sandbox.ts:404,414). El harness de CF DEBE exponer la misma forma para que
 * el mismo código de usuario corra idéntico en ambos runtimes (decisión cerrada:
 * "ctx es el contrato universal; el runtime es un detalle oculto").
 *
 * El test de paridad (core/__tests__/cf-contract-parity.test.ts) ancla los dos a
 * esta lista: si el vm cambia su ctx o el harness diverge, CI falla.
 *
 * Convenciones de llamada:
 * - legacy: `data` = primer argumento; `ctx` = segundo argumento.
 * - agent-first: `main(ctx)` or `main({ input, nodes })`.
 */
export const CTX_KEYS = [
  "input",
  "automation",
  "nodes",
  "user",
  "env",
  "secrets",
  "db",
  "http",
  "dypai",
  "storage",
  "compress",
  "now",
] as const;

export type CtxKey = (typeof CTX_KEYS)[number];
