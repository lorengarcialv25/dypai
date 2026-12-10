import { describe, expect, test } from "bun:test";
import type { Sql } from "postgres";
import { AgentWorkspaceNode } from "../index";
import { mockContext } from "../../__tests__/helpers";
import type { NodeExecutionContext } from "../../types";
import { getAtPath, setAtPath } from "../paths";
import { WORKSPACES_TABLE, EVENTS_TABLE, EVIDENCE_TABLE } from "../constants";

type WorkspaceRecord = {
  id: string;
  workspace_type: string;
  status: string;
  owner_user_id: string | null;
  state: Record<string, any>;
  version: number;
  metadata: Record<string, any>;
  finalized_at?: string | null;
};

function cloneJsonbParam<T = any>(value: unknown): T {
  if (value == null) return value as T;
  if (typeof value !== "object") return value as T;
  return structuredClone(value) as T;
}

function pathToSegments(pgPath: string): string[] {
  const inner = pgPath.replace(/^\{|\}$/g, "");
  const segments: string[] = [];
  let current = "";
  let inQuote = false;

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === '"') {
      inQuote = !inQuote;
      continue;
    }
    if (ch === "," && !inQuote) {
      if (current) segments.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (current) segments.push(current);
  return segments;
}

/** Plain jsonb_set — no-op when intermediate parents are missing (PostgreSQL semantics). */
function postgresJsonbSet(
  state: Record<string, any>,
  segments: string[],
  value: unknown,
): Record<string, any> {
  if (segments.length === 0) return state;

  let current: any = state;
  for (const segment of segments.slice(0, -1)) {
    if (current == null || typeof current !== "object" || Array.isArray(current)) {
      return state;
    }
    if (!(segment in current)) return state;
    current = current[segment];
  }

  const last = segments[segments.length - 1];
  const clone = structuredClone(state);
  let node: any = clone;
  for (const segment of segments.slice(0, -1)) {
    node = node[segment];
  }
  node[last] = value;
  return clone;
}

function extractJsonbValueSets(sql: string): Array<{ pgPath: string; paramIndex: number }> {
  const results: Array<{ pgPath: string; paramIndex: number }> = [];
  const re = /'(\{[^']+\})'::text\[\],\s*\$(\d+)::jsonb,\s*true/g;
  let match = re.exec(sql);
  while (match) {
    results.push({ pgPath: match[1], paramIndex: Number(match[2]) - 1 });
    match = re.exec(sql);
  }
  return results;
}

function extractJsonbAppend(sql: string): { pgPath: string; paramIndex: number } | null {
  const valueMatch = sql.match(/jsonb_build_array\(\$(\d+)::jsonb\)/);
  if (!valueMatch) return null;

  const pathMatches = [...sql.matchAll(/'(\{[^']+\})'::text\[\]/g)];
  if (!pathMatches.length) return null;

  return {
    pgPath: pathMatches[pathMatches.length - 1][1],
    paramIndex: Number(valueMatch[1]) - 1,
  };
}

function applyJsonbSetBySegments(
  state: Record<string, any>,
  segments: string[],
  value: unknown,
): Record<string, any> {
  if (segments.length === 0) return state;
  if (segments.length === 2 && segments[0] === "pending") {
    const pending = { ...(state.pending ?? {}) };
    pending[segments[1]] = value;
    return { ...state, pending };
  }
  const dotPath = segments.join(".");
  return setAtPath({ ...state }, dotPath, value);
}

function applyJsonbSet(state: Record<string, any>, pgPath: string, value: unknown): Record<string, any> {
  return applyJsonbSetBySegments(state, pathToSegments(pgPath), value);
}

function applyJsonbAppend(state: Record<string, any>, pgPath: string, value: unknown): Record<string, any> {
  const segments = pathToSegments(pgPath);
  const dotPath = segments.join(".");
  const current = getAtPath(state, dotPath);
  const arr = Array.isArray(current) ? [...current] : [];
  arr.push(cloneJsonbParam(value));
  return setAtPath({ ...state }, dotPath, arr);
}

function applyDeepJsonbSetQuery(
  state: Record<string, any>,
  sql: string,
  params: any[],
): Record<string, any> {
  const append = extractJsonbAppend(sql);
  if (append) {
    return applyJsonbAppend(state, append.pgPath, params[append.paramIndex]);
  }

  let next = { ...state };
  for (const { pgPath, paramIndex } of extractJsonbValueSets(sql)) {
    next = applyJsonbSet(next, pgPath, cloneJsonbParam(params[paramIndex]));
  }
  return next;
}

function readExpectedVersion(q: string, params: any[]): number | undefined {
  const match = q.match(/AND version = \$(\d+)/);
  if (!match) return undefined;
  const value = params[Number(match[1]) - 1];
  return typeof value === "number" ? value : undefined;
}

function makeWorkspaceSql(initialOwner = "user-1") {
  const workspaces = new Map<string, WorkspaceRecord>();
  const events: any[] = [];
  const evidence: any[] = [];
  let idCounter = 0;

  const sql: any = async (strings: TemplateStringsArray, ...values: any[]) => {
    const q = String(strings[0] ?? "");
    return sql.unsafe(q, values);
  };

  sql.unsafe = async (q: string, params: any[] = []) => {
    if (q.includes("CREATE TABLE")) return [];

    if (q.includes(`INSERT INTO ${WORKSPACES_TABLE}`)) {
      idCounter += 1;
      const id = `ws-${idCounter}`;
      const record: WorkspaceRecord = {
        id,
        workspace_type: params[0],
        status: "active",
        owner_user_id: params[2] ?? null,
        state: cloneJsonbParam(params[4]),
        version: 0,
        metadata: cloneJsonbParam(params[5]),
      };
      workspaces.set(id, record);
      return [{ id, version: 0, state: record.state }];
    }

    if (q.includes(`SELECT id, status, version, owner_user_id, state`) && q.includes("WHERE id = $1")) {
      const ws = workspaces.get(params[0]);
      if (!ws) return [];
      return [{ ...ws, state: ws.state }];
    }

    if (q.includes("jsonb_build_array") && q.includes("SET state =")) {
      const [id] = params;
      const ws = workspaces.get(id);
      if (!ws || ws.status !== "active") return [];
      const expectedVersion = readExpectedVersion(q, params);
      if (expectedVersion != null && ws.version !== expectedVersion) return [];
      ws.state = applyDeepJsonbSetQuery(ws.state, q, params);
      ws.version += 1;
      return [{ version: ws.version, state: ws.state }];
    }

    if (q.includes("position($3 in")) {
      const [id, pgPath, find, replace] = params;
      const ws = workspaces.get(id);
      if (!ws || ws.status !== "active") return [];
      const dotPath = pathToSegments(pgPath).join(".");
      const current = getAtPath(ws.state, dotPath);
      if (typeof current !== "string" || !current.includes(find)) return [];
      ws.state = setAtPath({ ...ws.state }, dotPath, current.replace(find, replace));
      ws.version += 1;
      return [{ version: ws.version, state: ws.state }];
    }

    if (q.includes("SET state =") && q.includes("jsonb_set")) {
      const [id] = params;
      const ws = workspaces.get(id);
      if (!ws || ws.status !== "active") return [];
      const expectedVersion = readExpectedVersion(q, params);
      if (expectedVersion != null && ws.version !== expectedVersion) return [];
      ws.state = applyDeepJsonbSetQuery(ws.state, q, params);
      ws.version += 1;
      return [{ version: ws.version, state: ws.state }];
    }

    if (q.includes("SET state = $2::jsonb")) {
      const [id, stateParam] = params;
      const ws = workspaces.get(id);
      if (!ws || ws.status !== "active") return [];
      if (params.length === 3 && ws.version !== params[2]) return [];
      ws.state = cloneJsonbParam(stateParam);
      ws.version += 1;
      return [{ version: ws.version, state: ws.state }];
    }

    if (q.includes("SET status = $2") && q.includes("finalized_at")) {
      const [id, status, setFinalized, clearFinalized] = params;
      const ws = workspaces.get(id);
      if (!ws) return [];
      ws.status = status;
      ws.version += 1;
      if (setFinalized) ws.finalized_at = new Date().toISOString();
      if (clearFinalized) ws.finalized_at = null;
      return [{ version: ws.version }];
    }

    if (q.includes(`INSERT INTO ${EVENTS_TABLE}`)) {
      events.push({ workspace_id: params[0], version: params[1], operation: params[2] });
      return [];
    }

    if (q.includes(`INSERT INTO ${EVIDENCE_TABLE}`)) {
      const evidenceId = `ev-${evidence.length + 1}`;
      evidence.push({ id: evidenceId, workspace_id: params[0], path: params[1] });
      return [{ id: evidenceId }];
    }

    throw new Error(`Unhandled SQL in mock: ${q.slice(0, 120)}`);
  };

  return {
    sql: sql as Sql,
    workspaces,
    events,
    evidence,
    initialOwner,
  };
}

function ctxWithSql(
  sql: Sql,
  input: Record<string, any>,
  user: Record<string, any> = { id: "user-1" },
): NodeExecutionContext {
  const base = mockContext(input);
  return {
    ...base,
    sql,
    context: {
      ...base.context,
      currentUser: user,
    },
  } as NodeExecutionContext;
}

describe("agent_workspace node", () => {
  test("create + read + write + project", async () => {
    const { sql } = makeWorkspaceSql();
    const create = await AgentWorkspaceNode.run(
      ctxWithSql(sql, {
        operation: "create",
        workspace_type: "business_plan",
        initial_state: { template_data: {}, pending: {} },
      }),
    );

    expect(create.ok).toBe(true);
    expect(create.workspace_id).toBeDefined();

    await AgentWorkspaceNode.run(
      ctxWithSql(sql, {
        operation: "write",
        workspace_id: create.workspace_id,
        path: "template_data.tam",
        value: "Large market",
      }),
    );

    const projected = await AgentWorkspaceNode.run(
      ctxWithSql(sql, {
        operation: "project",
        workspace_id: create.workspace_id,
        projection: { tam: "template_data.tam", pending: "pending" },
      }),
    );

    expect(projected.projection.tam).toBe("Large market");
  });

  test("merge writes multiple paths", async () => {
    const { sql } = makeWorkspaceSql();
    const create = await AgentWorkspaceNode.run(
      ctxWithSql(sql, {
        operation: "create",
        workspace_type: "test",
        initial_state: {},
      }),
    );

    await AgentWorkspaceNode.run(
      ctxWithSql(sql, {
        operation: "merge",
        workspace_id: create.workspace_id,
        values: {
          "template_data.a": "A",
          "template_data.b": "B",
        },
      }),
    );

    const read = await AgentWorkspaceNode.run(
      ctxWithSql(sql, {
        operation: "read",
        workspace_id: create.workspace_id,
        paths: ["template_data"],
      }),
    );

    expect(read.state.template_data).toEqual({ a: "A", b: "B" });
  });

  test("finalize blocks writes and reopen restores", async () => {
    const { sql } = makeWorkspaceSql();
    const create = await AgentWorkspaceNode.run(
      ctxWithSql(sql, {
        operation: "create",
        workspace_type: "test",
        initial_state: {},
      }),
    );

    await AgentWorkspaceNode.run(
      ctxWithSql(sql, {
        operation: "finalize",
        workspace_id: create.workspace_id,
      }),
    );

    await expect(
      AgentWorkspaceNode.run(
        ctxWithSql(sql, {
          operation: "write",
          workspace_id: create.workspace_id,
          path: "template_data.x",
          value: "blocked",
        }),
      ),
    ).rejects.toThrow(/finalized/i);

    await AgentWorkspaceNode.run(
      ctxWithSql(sql, {
        operation: "reopen",
        workspace_id: create.workspace_id,
      }),
    );

    const write = await AgentWorkspaceNode.run(
      ctxWithSql(sql, {
        operation: "write",
        workspace_id: create.workspace_id,
        path: "template_data.x",
        value: "ok",
      }),
    );

    expect(write.ok).toBe(true);
  });

  test("agent tool context uses bound workspace_id and ignores explicit arg", async () => {
    const { sql, workspaces } = makeWorkspaceSql();
    const create = await AgentWorkspaceNode.run(
      ctxWithSql(sql, {
        operation: "create",
        workspace_type: "test",
        initial_state: {},
      }),
    );

    const other = await AgentWorkspaceNode.run(
      ctxWithSql(sql, {
        operation: "create",
        workspace_type: "other",
        initial_state: { secret: true },
      }),
    );

    await AgentWorkspaceNode.run(
      ctxWithSql(
        sql,
        {
          operation: "write",
          workspace_id: other.workspace_id,
          path: "template_data.field",
          value: "should-not-leak",
        },
        {
          id: "user-1",
          trigger_source: "agent_tool",
          agent_workspace_id: create.workspace_id,
          agent_workspace_owner_user_id: "user-1",
        },
      ),
    );

    const read = await AgentWorkspaceNode.run(
      ctxWithSql(sql, {
        operation: "read",
        workspace_id: create.workspace_id,
        paths: ["template_data"],
      }),
    );

    expect(read.state.template_data.field).toBe("should-not-leak");
    expect(workspaces.get(other.workspace_id)?.state).toEqual({ secret: true });
    expect(workspaces.get(other.workspace_id)?.state.template_data).toBeUndefined();
  });

  test("parallel writes to different paths both persist via merge simulation", async () => {
    const { sql } = makeWorkspaceSql();
    const create = await AgentWorkspaceNode.run(
      ctxWithSql(sql, {
        operation: "create",
        workspace_type: "test",
        initial_state: {},
      }),
    );

    await Promise.all([
      AgentWorkspaceNode.run(
        ctxWithSql(sql, {
          operation: "write",
          workspace_id: create.workspace_id,
          path: "template_data.a",
          value: "A",
        }),
      ),
      AgentWorkspaceNode.run(
        ctxWithSql(sql, {
          operation: "write",
          workspace_id: create.workspace_id,
          path: "template_data.b",
          value: "B",
        }),
      ),
    ]);

    const read = await AgentWorkspaceNode.run(
      ctxWithSql(sql, {
        operation: "read",
        workspace_id: create.workspace_id,
        paths: ["template_data"],
      }),
    );

    expect(read.state.template_data).toEqual({ a: "A", b: "B" });
  });

  test("patch_text fails when find missing", async () => {
    const { sql } = makeWorkspaceSql();
    const create = await AgentWorkspaceNode.run(
      ctxWithSql(sql, {
        operation: "create",
        workspace_type: "test",
        initial_state: { sections: { intro: { content: "hello world" } } },
      }),
    );

    await expect(
      AgentWorkspaceNode.run(
        ctxWithSql(sql, {
          operation: "patch_text",
          workspace_id: create.workspace_id,
          path: "sections.intro.content",
          find: "missing",
          replace: "x",
        }),
      ),
    ).rejects.toThrow(/not found/i);
  });

  test("mark_pending and list_pending", async () => {
    const { sql } = makeWorkspaceSql();
    const create = await AgentWorkspaceNode.run(
      ctxWithSql(sql, {
        operation: "create",
        workspace_type: "test",
        initial_state: {},
      }),
    );

    await AgentWorkspaceNode.run(
      ctxWithSql(sql, {
        operation: "mark_pending",
        workspace_id: create.workspace_id,
        path: "template_data.investment",
        reason: "Missing budget",
      }),
    );

    const pending = await AgentWorkspaceNode.run(
      ctxWithSql(sql, {
        operation: "list_pending",
        workspace_id: create.workspace_id,
      }),
    );

    expect(pending.pending["template_data.investment"]).toBe("Missing budget");
  });

  test("parallel merge and mark_pending both persist", async () => {
    const { sql } = makeWorkspaceSql();
    const create = await AgentWorkspaceNode.run(
      ctxWithSql(sql, {
        operation: "create",
        workspace_type: "test",
        initial_state: {},
      }),
    );

    await Promise.all([
      AgentWorkspaceNode.run(
        ctxWithSql(sql, {
          operation: "merge",
          workspace_id: create.workspace_id,
          values: { "template_data.a": "A" },
        }),
      ),
      AgentWorkspaceNode.run(
        ctxWithSql(sql, {
          operation: "mark_pending",
          workspace_id: create.workspace_id,
          path: "template_data.b",
          reason: "missing",
        }),
      ),
    ]);

    const read = await AgentWorkspaceNode.run(
      ctxWithSql(sql, {
        operation: "read",
        workspace_id: create.workspace_id,
        paths: ["template_data", "pending"],
      }),
    );

    expect(read.state.template_data).toEqual({ a: "A" });
    expect(read.state.pending["template_data.b"]).toBe("missing");
  });

  test("ownerless workspace rejects direct access", async () => {
    const { sql } = makeWorkspaceSql(null as any);
    const create = await AgentWorkspaceNode.run(
      ctxWithSql(
        sql,
        {
          operation: "create",
          workspace_type: "test",
          initial_state: {},
        },
        {},
      ),
    );

    await expect(
      AgentWorkspaceNode.run(
        ctxWithSql(sql, {
          operation: "read",
          workspace_id: create.workspace_id,
        }, { id: "user-2" }),
      ),
    ).rejects.toThrow(/ownerless workspaces/i);
  });

  test("write accepts string values", async () => {
    const { sql } = makeWorkspaceSql();
    const create = await AgentWorkspaceNode.run(
      ctxWithSql(sql, {
        operation: "create",
        workspace_type: "test",
        initial_state: {},
      }),
    );

    await AgentWorkspaceNode.run(
      ctxWithSql(sql, {
        operation: "write",
        workspace_id: create.workspace_id,
        path: "template_data.note",
        value: "plain text value",
      }),
    );

    const read = await AgentWorkspaceNode.run(
      ctxWithSql(sql, {
        operation: "read",
        workspace_id: create.workspace_id,
        paths: ["template_data.note"],
      }),
    );

    expect(read.state["template_data.note"]).toBe("plain text value");
  });

  test("write accepts numeric values without treating them as expected_version", async () => {
    const { sql } = makeWorkspaceSql();
    const create = await AgentWorkspaceNode.run(
      ctxWithSql(sql, {
        operation: "create",
        workspace_type: "test",
        initial_state: {},
      }),
    );

    await AgentWorkspaceNode.run(
      ctxWithSql(sql, {
        operation: "write",
        workspace_id: create.workspace_id,
        path: "template_data.score",
        value: 42,
      }),
    );

    const read = await AgentWorkspaceNode.run(
      ctxWithSql(sql, {
        operation: "read",
        workspace_id: create.workspace_id,
        paths: ["template_data.score"],
      }),
    );

    expect(read.state["template_data.score"]).toBe(42);
  });

  test("plain jsonb_set mock rejects missing parents (postgres semantics)", () => {
    const next = postgresJsonbSet({}, ["template_data", "note"], "hello");
    expect(next).toEqual({});
  });

  test("append on nested path from empty state", async () => {
    const { sql } = makeWorkspaceSql();
    const create = await AgentWorkspaceNode.run(
      ctxWithSql(sql, {
        operation: "create",
        workspace_type: "test",
        initial_state: {},
      }),
    );

    await AgentWorkspaceNode.run(
      ctxWithSql(sql, {
        operation: "append",
        workspace_id: create.workspace_id,
        path: "evidence.template_data.items",
        value: { id: "ev-1" },
      }),
    );

    const read = await AgentWorkspaceNode.run(
      ctxWithSql(sql, {
        operation: "read",
        workspace_id: create.workspace_id,
        paths: ["evidence"],
      }),
    );

    expect(read.state.evidence).toEqual({
      template_data: { items: [{ id: "ev-1" }] },
    });
  });
});
