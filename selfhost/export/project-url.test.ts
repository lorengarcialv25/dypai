// bun test selfhost/export/project-url.test.ts
import { describe, expect, test } from "bun:test";
import { DEFAULT_PG_CLUSTER, clusterEnvName, projectDatabaseUrl } from "../admin/commands/bundle.ts";

describe("projectDatabaseUrl (cloud projects in several Postgres clusters)", () => {
  const T = "postgresql://ro:pw@{cluster}-rw.default.svc.cluster.local:5432/{db}";

  test("template: {cluster} from pg_cluster_name and {db}", () => {
    expect(projectDatabaseUrl({ PROJECT_DATABASE_URL: T }, "dypai-postgres-pro-2", "project_a_b"))
      .toBe("postgresql://ro:pw@dypai-postgres-pro-2-rw.default.svc.cluster.local:5432/project_a_b");
  });

  test("empty or NULL cluster = the shared default cluster, like Core", () => {
    for (const c of [null, undefined, "", "  "]) {
      expect(projectDatabaseUrl({ PROJECT_DATABASE_URL: T }, c, "d")).toContain(`@${DEFAULT_PG_CLUSTER}-rw.`);
    }
  });

  test("a per-cluster variable wins over the template, only for that cluster", () => {
    const env = { PROJECT_DATABASE_URL: T, [clusterEnvName("nutridermal")]: "postgresql://other:pw2@nutridermal-rw:5432/{db}" };
    expect(clusterEnvName("dypai-postgres-free")).toBe("PROJECT_DATABASE_URL_DYPAI_POSTGRES_FREE");
    expect(projectDatabaseUrl(env, "nutridermal", "x")).toBe("postgresql://other:pw2@nutridermal-rw:5432/x");
    expect(projectDatabaseUrl(env, "dypai-postgres-free", "x")).toContain("@dypai-postgres-free-rw.");
  });

  test("a template without {cluster} keeps working (single cluster)", () => {
    expect(projectDatabaseUrl({ PROJECT_DATABASE_URL: "postgresql://ro@h/{db}" }, "anything", "d")).toBe("postgresql://ro@h/d");
  });

  test("refuses a cluster name that could change the host, a missing URL, or no {db}", () => {
    expect(() => projectDatabaseUrl({ PROJECT_DATABASE_URL: T }, "evil.example.com/", "d")).toThrow(/invalid pg_cluster_name/);
    expect(() => projectDatabaseUrl({ PROJECT_DATABASE_URL: T }, "a@b", "d")).toThrow(/invalid pg_cluster_name/);
    expect(() => projectDatabaseUrl({}, "c", "d")).toThrow(/PROJECT_DATABASE_URL_C/);
    expect(() => projectDatabaseUrl({ PROJECT_DATABASE_URL: "postgresql://h/fixed" }, "c", "d")).toThrow(/\{db\}/);
  });

  test("the database name is URL-encoded", () => {
    expect(projectDatabaseUrl({ PROJECT_DATABASE_URL: T }, "c", "a/b")).toMatch(/\/a%2Fb$/);
  });
});
