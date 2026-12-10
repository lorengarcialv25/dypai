/** Bound aggregate synchronous compiler work so HTTP health can run between nodes.
 * A resolved Promise only drains microtasks; setImmediate returns control to I/O.
 * Individual node parsing remains synchronous and is not a sandbox boundary.
 */
export function createCompilerYield(): () => Promise<void> {
  let lastYield = performance.now();
  return async () => {
    if (performance.now() - lastYield < 8) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
    lastYield = performance.now();
  };
}
