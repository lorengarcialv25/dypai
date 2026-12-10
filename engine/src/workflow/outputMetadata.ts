import type { StepConfig } from "./stepExecutor";
import type { WorkflowNodeOutputMetadata } from "./context";

function stripSqlNoise(sql: string): string {
  return sql
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/\s+/g, " ")
    .trim();
}

function isWordAt(sql: string, index: number, word: string): boolean {
  if (sql.slice(index, index + word.length).toLowerCase() !== word) return false;
  const before = index === 0 ? "" : sql[index - 1];
  const after = sql[index + word.length] || "";
  return !/[A-Za-z0-9_]/.test(before) && !/[A-Za-z0-9_]/.test(after);
}

function skipDoubleQuotedIdentifier(sql: string, index: number): number {
  if (sql[index] !== "\"") return index;
  for (let i = index + 1; i < sql.length; i++) {
    if (sql[i] !== "\"") continue;
    if (sql[i + 1] === "\"") {
      i++;
      continue;
    }
    return i;
  }
  return sql.length - 1;
}

function skipSqlSpaces(sql: string, index: number): number {
  let i = index;
  while (i < sql.length && /\s/.test(sql[i])) i++;
  return i;
}

function findMatchingParen(sql: string, openIndex: number): number {
  if (sql[openIndex] !== "(") return -1;
  let depth = 0;
  for (let i = openIndex; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "\"") {
      i = skipDoubleQuotedIdentifier(sql, i);
      continue;
    }
    if (ch === "(") {
      depth++;
      continue;
    }
    if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

type OuterSelectInfo = {
  selectList: string;
  hasFrom: boolean;
};

function findOuterSelectInfo(sqlText: string): OuterSelectInfo | undefined {
  const sql = stripSqlNoise(sqlText);
  if (!sql) return undefined;

  let depth = 0;
  let selectStart = -1;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "\"") {
      i = skipDoubleQuotedIdentifier(sql, i);
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);

    if (depth !== 0) continue;
    if (selectStart < 0 && isWordAt(sql, i, "select")) {
      selectStart = i + "select".length;
      i += "select".length - 1;
      continue;
    }
    if (selectStart >= 0 && isWordAt(sql, i, "from")) {
      return {
        selectList: sql.slice(selectStart, i).trim(),
        hasFrom: true,
      };
    }
  }

  if (selectStart >= 0) {
    return {
      selectList: sql.slice(selectStart).trim(),
      hasFrom: false,
    };
  }
  return undefined;
}

function hasTopLevelLimitOne(sqlText: string): boolean {
  const sql = stripSqlNoise(sqlText);
  let depth = 0;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "\"") {
      i = skipDoubleQuotedIdentifier(sql, i);
      continue;
    }
    if (ch === "(") {
      depth++;
      continue;
    }
    if (ch === ")") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth !== 0 || !isWordAt(sql, i, "limit")) continue;

    const tail = sql.slice(skipSqlSpaces(sql, i + "limit".length));
    return /^1(?:\D|$)/.test(tail);
  }
  return false;
}

function hasTopLevelFetchOne(sqlText: string): boolean {
  const sql = stripSqlNoise(sqlText);
  let depth = 0;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "\"") {
      i = skipDoubleQuotedIdentifier(sql, i);
      continue;
    }
    if (ch === "(") {
      depth++;
      continue;
    }
    if (ch === ")") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth !== 0 || !isWordAt(sql, i, "fetch")) continue;

    let cursor = skipSqlSpaces(sql, i + "fetch".length);
    if (isWordAt(sql, cursor, "first")) cursor += "first".length;
    else if (isWordAt(sql, cursor, "next")) cursor += "next".length;
    else continue;
    cursor = skipSqlSpaces(sql, cursor);
    return /^1(?:\D|$)/.test(sql.slice(cursor));
  }
  return false;
}

function hasTopLevelGroupBy(sqlText: string): boolean {
  const sql = stripSqlNoise(sqlText);
  let depth = 0;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "\"") {
      i = skipDoubleQuotedIdentifier(sql, i);
      continue;
    }
    if (ch === "(") {
      depth++;
      continue;
    }
    if (ch === ")") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth !== 0 || !isWordAt(sql, i, "group")) continue;

    const restStart = i + "group".length;
    const rest = sql.slice(restStart);
    const byOffset = rest.search(/\S/);
    if (byOffset >= 0 && isWordAt(sql, restStart + byOffset, "by")) return true;
  }
  return false;
}

function hasTopLevelSetOperation(sqlText: string): boolean {
  const sql = stripSqlNoise(sqlText);
  let depth = 0;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "\"") {
      i = skipDoubleQuotedIdentifier(sql, i);
      continue;
    }
    if (ch === "(") {
      depth++;
      continue;
    }
    if (ch === ")") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth !== 0) continue;
    if (isWordAt(sql, i, "union") || isWordAt(sql, i, "intersect") || isWordAt(sql, i, "except")) {
      return true;
    }
  }
  return false;
}

const AGGREGATE_FUNCTIONS = ["count", "sum", "avg", "min", "max", "json_agg", "jsonb_agg", "array_agg", "string_agg"];
const SET_RETURNING_FUNCTIONS = ["generate_series", "unnest", "json_each", "jsonb_each", "json_array_elements", "jsonb_array_elements"];

function isWindowAggregateCall(sql: string, openIndex: number): boolean {
  const closeIndex = findMatchingParen(sql, openIndex);
  if (closeIndex < 0) return false;

  let cursor = skipSqlSpaces(sql, closeIndex + 1);
  if (isWordAt(sql, cursor, "filter")) {
    cursor = skipSqlSpaces(sql, cursor + "filter".length);
    if (sql[cursor] === "(") {
      const filterClose = findMatchingParen(sql, cursor);
      if (filterClose >= 0) cursor = skipSqlSpaces(sql, filterClose + 1);
    }
  }

  return isWordAt(sql, cursor, "over");
}

function hasOuterAggregateFunction(selectList: string): boolean {
  let depth = 0;
  const activeSubqueryDepths: number[] = [];
  const insideSubquery = () => activeSubqueryDepths.some(d => d <= depth);

  for (let i = 0; i < selectList.length; i++) {
    const ch = selectList[i];
    if (ch === "\"") {
      i = skipDoubleQuotedIdentifier(selectList, i);
      continue;
    }
    if (ch === "(") {
      depth++;
      continue;
    }
    if (ch === ")") {
      const stillActive = activeSubqueryDepths.filter(d => d < depth);
      activeSubqueryDepths.splice(0, activeSubqueryDepths.length, ...stillActive);
      depth = Math.max(0, depth - 1);
      continue;
    }

    if (depth > 0 && isWordAt(selectList, i, "select")) {
      activeSubqueryDepths.push(depth);
      i += "select".length - 1;
      continue;
    }

    for (const fn of AGGREGATE_FUNCTIONS) {
      if (!isWordAt(selectList, i, fn)) continue;
      const openIndex = skipSqlSpaces(selectList, i + fn.length);
      if (selectList[openIndex] === "(" && !insideSubquery() && !isWindowAggregateCall(selectList, openIndex)) return true;
    }
  }

  return false;
}

function hasOuterSetReturningFunction(selectList: string): boolean {
  let depth = 0;
  const activeSubqueryDepths: number[] = [];
  const insideSubquery = () => activeSubqueryDepths.some(d => d <= depth);

  for (let i = 0; i < selectList.length; i++) {
    const ch = selectList[i];
    if (ch === "\"") {
      i = skipDoubleQuotedIdentifier(selectList, i);
      continue;
    }
    if (ch === "(") {
      depth++;
      continue;
    }
    if (ch === ")") {
      const stillActive = activeSubqueryDepths.filter(d => d < depth);
      activeSubqueryDepths.splice(0, activeSubqueryDepths.length, ...stillActive);
      depth = Math.max(0, depth - 1);
      continue;
    }

    if (depth > 0 && isWordAt(selectList, i, "select")) {
      activeSubqueryDepths.push(depth);
      i += "select".length - 1;
      continue;
    }

    if (insideSubquery()) continue;
    for (const fn of SET_RETURNING_FUNCTIONS) {
      if (!isWordAt(selectList, i, fn)) continue;
      const openIndex = skipSqlSpaces(selectList, i + fn.length);
      if (selectList[openIndex] === "(") return true;
    }
  }

  return false;
}

function inferSqlCardinality(query: unknown): WorkflowNodeOutputMetadata | undefined {
  if (typeof query !== "string" || query.trim().length === 0) return undefined;
  const sql = stripSqlNoise(query);
  if (!sql) return undefined;

  if (hasTopLevelLimitOne(sql) || hasTopLevelFetchOne(sql)) {
    return { cardinality: "single" };
  }

  if (/\breturning\b/i.test(sql) && /^insert\b/i.test(sql.trim())) {
    return { cardinality: "single" };
  }

  const startsLikeRead = /^(select|with)\b/i.test(sql);
  if (startsLikeRead && hasTopLevelSetOperation(sql)) return { cardinality: "many" };

  const outerSelect = findOuterSelectInfo(sql);
  const outerSelectList = outerSelect?.selectList;
  if (startsLikeRead && outerSelect && !outerSelect.hasFrom && !hasOuterSetReturningFunction(outerSelect.selectList)) {
    return { cardinality: "single" };
  }

  const hasAggregate = outerSelectList ? hasOuterAggregateFunction(outerSelectList) : false;
  const hasGroupBy = hasTopLevelGroupBy(sql);
  if (startsLikeRead && hasAggregate && !hasGroupBy) {
    return { cardinality: "single" };
  }

  return { cardinality: "many" };
}

function explicitOutputCardinality(
  resolvedParams: Record<string, any>,
  step: StepConfig,
): WorkflowNodeOutputMetadata | undefined {
  const raw =
    resolvedParams.output_cardinality ??
    (step as unknown as Record<string, unknown>).output_cardinality;
  if (raw === "single" || raw === "many" || raw === "zero_or_one") {
    return { cardinality: raw };
  }
  return undefined;
}

export function inferWorkflowNodeOutputMetadata(
  step: StepConfig,
  resolvedParams: Record<string, any>,
  result: any,
): WorkflowNodeOutputMetadata | undefined {
  if (step.node_type !== "dypai_database") return undefined;

  const explicit = explicitOutputCardinality(resolvedParams, step);
  const operation = String(resolvedParams.operation || "");
  switch (operation) {
    case "query":
    case "custom_query":
      return explicit ?? inferSqlCardinality(resolvedParams.query);

    case "select":
    case "update":
    case "delete":
    case "copy_to":
      return { cardinality: "many" };

    case "aggregate":
    case "upsert":
      return { cardinality: "single" };

    case "insert": {
      const isBulk = resolvedParams.mode === "bulk" || Array.isArray(resolvedParams.data);
      return { cardinality: isBulk ? "many" : "single" };
    }

    case "mutation": {
      if (Array.isArray(result)) {
        if (resolvedParams.insert !== undefined && resolvedParams.on_conflict) {
          return { cardinality: "zero_or_one" };
        }
        return { cardinality: "many" };
      }
      if (result && typeof result === "object") return { cardinality: "single" };
      return undefined;
    }

    default:
      return undefined;
  }
}
