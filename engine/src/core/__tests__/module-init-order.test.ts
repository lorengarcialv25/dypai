import { describe, expect, test } from "bun:test";
// RT-3 regression guard: importing the realtime chain (which pulls
// project-context -> project-config, the formerly Redis-side-effectful hub) must
// NOT leave config-crypto's exports in a partial/TDZ state. Statically importing
// the chain alongside the leaf exports and asserting they resolve catches a
// reintroduced import cycle (the old "Export named 'encryptCacheBlob' not found").
import { runWithProjectContext } from "../project-context";
import { isPoolMode } from "../pool-mode";
import { encryptCacheBlob, decryptCacheBlob } from "../config-crypto";

describe("module init order (RT-3 circular-import guard)", () => {
  test("realtime chain + leaf exports resolve to functions", () => {
    expect(typeof runWithProjectContext).toBe("function");
    expect(typeof isPoolMode).toBe("function");
    expect(typeof encryptCacheBlob).toBe("function");
    expect(typeof decryptCacheBlob).toBe("function");
  });

  test("config-crypto round-trips even when loaded via the realtime chain", () => {
    const blob = JSON.stringify({ jwt_secret: "X", project_id: "p" });
    expect(decryptCacheBlob(encryptCacheBlob(blob))).toBe(blob);
  });
});
