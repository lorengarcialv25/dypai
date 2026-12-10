import { WorkflowContext } from "./context";

export interface Condition {
  left: any;
  operator: "eq" | "neq" | "gt" | "gte" | "lt" | "lte" | "contains" | "exists" | "is_empty";
  right?: any;
}

export class WorkflowUtils {
  /**
   * Evalúa una condición simple entre dos valores
   */
  public static compareValues(left: any, operator: string, right: any): boolean {
    const leftVal = left;
    const rightVal = right;

    switch (operator) {
      case "eq": return leftVal == rightVal;
      case "neq": return leftVal != rightVal;
      case "gt": return leftVal > rightVal;
      case "gte": return leftVal >= rightVal;
      case "lt": return leftVal < rightVal;
      case "lte": return leftVal <= rightVal;
      case "exists": return leftVal !== undefined && leftVal !== null;
      case "not_exists": return leftVal === undefined || leftVal === null;
      case "is_empty": return leftVal === undefined || leftVal === null || leftVal === "" || (Array.isArray(leftVal) && leftVal.length === 0);
      case "is_not_empty": return !this.compareValues(leftVal, "is_empty", null);
      case "contains": 
        if (Array.isArray(leftVal)) return leftVal.includes(rightVal);
        if (typeof leftVal === "string") return leftVal.includes(String(rightVal));
        return false;
      case "not_contains": return !this.compareValues(leftVal, "contains", rightVal);
      case "starts_with": return typeof leftVal === "string" && leftVal.startsWith(String(rightVal));
      case "not_starts_with": return !this.compareValues(leftVal, "starts_with", rightVal);
      case "ends_with": return typeof leftVal === "string" && leftVal.endsWith(String(rightVal));
      case "not_ends_with": return !this.compareValues(leftVal, "ends_with", rightVal);
      case "is_true": return leftVal === true || leftVal === "true";
      case "is_false": return leftVal === false || leftVal === "false";
      case "length_eq": return (Array.isArray(leftVal) || typeof leftVal === "string") && leftVal.length === Number(rightVal);
      case "length_gt": return (Array.isArray(leftVal) || typeof leftVal === "string") && leftVal.length > Number(rightVal);
      case "length_lt": return (Array.isArray(leftVal) || typeof leftVal === "string") && leftVal.length < Number(rightVal);
      default: return false;
    }
  }

  /**
   * Evalúa un grupo de condiciones (Condition Builder).
   *
   * `conditions` llega YA renderizado por el step executor (es un parámetro en
   * modo plantilla). No se vuelve a renderizar aquí: una segunda pasada
   * evaluaría como plantilla el RESULTADO de la primera, es decir, los datos de
   * la petición (`${secrets.X}` enviado por un usuario anónimo se resolvería).
   * `_context` se conserva en la firma por compatibilidad con los llamantes.
   */
  public static evaluateConditions(
    conditions: Condition[],
    combine: "all" | "any",
    _context?: WorkflowContext
  ): boolean {
    if (!conditions || conditions.length === 0) return true;

    const results = conditions.map((cond) => this.compareValues(cond.left, cond.operator, cond.right));

    return combine === "any" ? results.some((r) => r) : results.every((r) => r);
  }
}
