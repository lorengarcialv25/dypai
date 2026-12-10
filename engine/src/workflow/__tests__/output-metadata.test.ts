import { describe, expect, it } from "bun:test";
import { inferWorkflowNodeOutputMetadata } from "../outputMetadata";

const databaseStep = { node_type: "dypai_database" } as any;

describe("workflow output metadata inference", () => {
  it("ignores LIMIT 1 inside CTEs when inferring query cardinality", () => {
    const metadata = inferWorkflowNodeOutputMetadata(
      databaseStep,
      {
        operation: "query",
        query: `
          WITH first_user AS (
            SELECT id FROM auth."user" LIMIT 1
          )
          SELECT m.metric_name, m.value
          FROM public.metric_events m, first_user
        `,
      },
      [],
    );

    expect(metadata?.cardinality).toBe("many");
  });

  it("treats outer LIMIT 1 queries as single-row outputs", () => {
    const metadata = inferWorkflowNodeOutputMetadata(
      databaseStep,
      {
        operation: "query",
        query: `
          WITH scoped_events AS (
            SELECT * FROM public.metric_events
          )
          SELECT metric_name, value
          FROM scoped_events
          LIMIT 1
        `,
      },
      [],
    );

    expect(metadata?.cardinality).toBe("single");
  });

  it("uses the outer SELECT for aggregate cardinality inference", () => {
    const cteAggregate = inferWorkflowNodeOutputMetadata(
      databaseStep,
      {
        operation: "query",
        query: `
          WITH category_counts AS (
            SELECT category, COUNT(*) AS total
            FROM public.metric_events
            GROUP BY category
          )
          SELECT category, total
          FROM category_counts
        `,
      },
      [],
    );

    const outerAggregate = inferWorkflowNodeOutputMetadata(
      databaseStep,
      {
        operation: "query",
        query: `
          WITH scoped_events AS (
            SELECT * FROM public.metric_events
          )
          SELECT COUNT(*)::int AS total_events
          FROM scoped_events
        `,
      },
      [],
    );

    expect(cteAggregate?.cardinality).toBe("many");
    expect(outerAggregate?.cardinality).toBe("single");
  });

  it("treats top-level SELECT without FROM as single-row scalar output", () => {
    const scalarExpression = inferWorkflowNodeOutputMetadata(
      databaseStep,
      {
        operation: "query",
        query: "SELECT 1 AS ok",
      },
      [{ ok: 1 }],
    );

    const dashboardMetrics = inferWorkflowNodeOutputMetadata(
      databaseStep,
      {
        operation: "query",
        query: `
          SELECT
            (SELECT COUNT(*)::int FROM public.members WHERE deleted_at IS NULL) AS total_members,
            (SELECT COUNT(*)::int FROM public.members WHERE deleted_at IS NULL AND status = 'active') AS active_members,
            (SELECT COUNT(*)::int FROM public.classes) AS total_classes,
            (
              SELECT COUNT(*)::int
              FROM public.classes c
              WHERE lower(trim(c.day)) = lower(trim(to_char(CURRENT_TIMESTAMP, 'FMDay')))
            ) AS classes_today
        `,
      },
      [{ total_members: 15, active_members: 12, total_classes: 19, classes_today: 2 }],
    );

    expect(scalarExpression?.cardinality).toBe("single");
    expect(dashboardMetrics?.cardinality).toBe("single");
  });

  it("keeps top-level SELECT without FROM as many when it uses set-returning functions", () => {
    const series = inferWorkflowNodeOutputMetadata(
      databaseStep,
      {
        operation: "query",
        query: "SELECT generate_series(1, 10) AS n",
      },
      [{ n: 1 }, { n: 2 }],
    );

    const nestedSeriesCount = inferWorkflowNodeOutputMetadata(
      databaseStep,
      {
        operation: "query",
        query: "SELECT (SELECT COUNT(*) FROM generate_series(1, 10))::int AS total",
      },
      [{ total: 10 }],
    );

    expect(series?.cardinality).toBe("many");
    expect(nestedSeriesCount?.cardinality).toBe("single");
  });

  it("keeps multi-row cardinality for single-row fragments inside larger queries", () => {
    const scalarSubqueryLimit = inferWorkflowNodeOutputMetadata(
      databaseStep,
      {
        operation: "query",
        query: `
          SELECT
            m.metric_name,
            (SELECT id FROM auth."user" LIMIT 1) AS sample_user_id
          FROM public.metric_events m
        `,
      },
      [],
    );

    const windowAggregate = inferWorkflowNodeOutputMetadata(
      databaseStep,
      {
        operation: "query",
        query: `
          SELECT
            metric_name,
            COUNT(*) OVER () AS total_count
          FROM public.metric_events
        `,
      },
      [],
    );

    const aggregateUnion = inferWorkflowNodeOutputMetadata(
      databaseStep,
      {
        operation: "query",
        query: `
          SELECT COUNT(*) AS total FROM public.metric_events
          UNION ALL
          SELECT COUNT(*) AS total FROM public.metric_events_archive
        `,
      },
      [],
    );

    expect(scalarSubqueryLimit?.cardinality).toBe("many");
    expect(windowAggregate?.cardinality).toBe("many");
    expect(aggregateUnion?.cardinality).toBe("many");
  });

  it("keeps UPDATE RETURNING as many-row output for backward compatibility", () => {
    const metadata = inferWorkflowNodeOutputMetadata(
      databaseStep,
      {
        operation: "query",
        query: `
          UPDATE public.payments
          SET status = 'paid'
          WHERE patient_id = $1
          RETURNING id, status
        `,
      },
      [{ id: "pay_1", status: "paid" }],
    );

    expect(metadata?.cardinality).toBe("many");
  });

  it("honors explicit output_cardinality over SQL inference", () => {
    const metadata = inferWorkflowNodeOutputMetadata(
      databaseStep,
      {
        operation: "query",
        output_cardinality: "single",
        query: "SELECT id, email FROM public.patients WHERE id = $1 LIMIT 1",
      },
      [{ id: "p1", email: "a@b.c" }],
    );

    expect(metadata?.cardinality).toBe("single");
  });

  it("treats INSERT RETURNING as single-row output", () => {
    const metadata = inferWorkflowNodeOutputMetadata(
      databaseStep,
      {
        operation: "query",
        query: `
          INSERT INTO public.payments (patient_id, amount, status)
          VALUES ($1, 0, 'pending')
          RETURNING id
        `,
      },
      [{ id: "pay_1" }],
    );

    expect(metadata?.cardinality).toBe("single");
  });

  it("still detects top-level single-row query hints", () => {
    const quotedLimitColumn = inferWorkflowNodeOutputMetadata(
      databaseStep,
      {
        operation: "query",
        query: `
          SELECT "limit", metric_name
          FROM public.metric_events
          LIMIT 1
        `,
      },
      [],
    );

    const fetchFirst = inferWorkflowNodeOutputMetadata(
      databaseStep,
      {
        operation: "query",
        query: `
          SELECT metric_name
          FROM public.metric_events
          FETCH FIRST 1 ROW ONLY
        `,
      },
      [],
    );

    expect(quotedLimitColumn?.cardinality).toBe("single");
    expect(fetchFirst?.cardinality).toBe("single");
  });
});
