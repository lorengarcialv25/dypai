import { describe, expect, test } from "bun:test";
import { validateWorkspaceForAgentBinding } from "../context";
import { WORKSPACES_TABLE } from "../constants";

function makeSql(workspaces: Record<string, any>) {
  return {
    unsafe: async (q: string, params: any[] = []) => {
      if (q.includes("SELECT id, status, version, owner_user_id, state")) {
        const ws = workspaces[params[0]];
        if (!ws) return [];
        return [{ ...ws }];
      }
      return [];
    },
  } as any;
}

describe("validateWorkspaceForAgentBinding", () => {
  test("allows owner access", async () => {
    const sql = makeSql({
      "ws-1": {
        id: "ws-1",
        status: "active",
        version: 1,
        owner_user_id: "user-a",
        state: {},
      },
    });

    const result = await validateWorkspaceForAgentBinding(sql, "ws-1", "user-a");
    expect(result.owner_user_id).toBe("user-a");
  });

  test("denies cross-user access", async () => {
    const sql = makeSql({
      "ws-1": {
        id: "ws-1",
        status: "active",
        version: 1,
        owner_user_id: "user-a",
        state: {},
      },
    });

    await expect(
      validateWorkspaceForAgentBinding(sql, "ws-1", "user-b"),
    ).rejects.toThrow(/does not belong/i);
  });
});
