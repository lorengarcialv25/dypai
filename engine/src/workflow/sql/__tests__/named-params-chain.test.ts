/**
 * Runtime half of the named-SQL-param contract: workflow_code → $1/$2 binds.
 *
 * The compiler half lives with its source in workflow-core's
 * sqlNamedParams.test.ts and adapters.test.ts. Keeping the compiler output as
 * a fixture here makes the engine suite hermetic in its standalone repository.
 */
import { describe, expect, test } from "bun:test";
import { WorkflowContext } from "../../context";
import { processRuntimePlaceholders } from "../placeholders";

const UUID = "11111111-1111-4111-8111-111111111111";

describe("named SQL params — runtime contract", () => {
  test("distinct compiler slots resolve to distinct runtime binds", () => {
    const compiledQuery =
      "SELECT 1 AS ok WHERE coach_id = ${params.coach}::uuid AND user_id = ${params.user}";
    const compiledParams: Record<string, string> = {
      coach: "${current_user_id}",
      user: "${current_user_id}",
    };

    // Exercise the same recursive placeholder resolver used by stepExecutor.
    const context = new WorkflowContext({}, { id: UUID, role: "coach" });
    const resolvedParams = context.resolvePlaceholders(compiledParams);
    expect(resolvedParams).toEqual({ coach: UUID, user: UUID });

    const { query, params } = processRuntimePlaceholders(compiledQuery, {
      params: resolvedParams,
      currentUser: { id: UUID },
    });

    expect(query).toBe("SELECT 1 AS ok WHERE coach_id = $1::uuid AND user_id = $2");
    expect(params).toEqual([UUID, UUID]);
    expect(params.length).toBe(2);
  });
});
