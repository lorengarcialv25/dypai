/**
 * pool-mode.ts — single source of truth for pool vs dedicated mode.
 *
 * Leaf module (imports only ./config) so the many modules that only need this
 * one flag don't import the heavier, Redis-side-effectful project-config hub —
 * part of breaking the import cycle behind RT-3. project-config re-exports
 * isPoolMode for backward compatibility; prefer importing from here.
 */
import { getSettings } from "./config";

/** Engine running in shared pool mode (no PROJECT_ID, or PROJECT_ID="pool") vs dedicated. */
export function isPoolMode(): boolean {
  const pid = getSettings().PROJECT_ID;
  return !pid || pid === "pool";
}
