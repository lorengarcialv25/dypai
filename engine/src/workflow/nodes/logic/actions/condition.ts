import { evaluateExpression } from "../../../../core/sandbox";

export function evaluateLogicCondition(condition: unknown): boolean {
  if (condition === true || condition === "true") return true;
  if (
    condition === false ||
    condition === "false" ||
    condition === null ||
    condition === undefined ||
    condition === "" ||
    condition === 0
  ) {
    return false;
  }

  if (typeof condition !== "string") return Boolean(condition);

  const trimmed = condition.trim();
  if (!trimmed) return false;

  try {
    return Boolean(evaluateExpression(trimmed, {}));
  } catch {
    // Security-sensitive branches must fail closed. Invalid or unsupported
    // expressions can never be treated as a truthy authorization decision.
    return false;
  }
}
