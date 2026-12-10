import type { DypaiNodeDefinition, DypaiParameter } from "./types";

/** Whether a parameter is visible for the current node configuration. */
export function parameterApplies(paramDef: DypaiParameter, params: Record<string, any>): boolean {
  const show = paramDef.displayOptions?.show;
  const hide = paramDef.displayOptions?.hide;

  if (show && typeof show === "object") {
    for (const [condKey, condValues] of Object.entries(show)) {
      if (!Array.isArray(condValues)) continue;
      const currentValue = params[condKey];
      if (!condValues.includes(currentValue)) return false;
    }
  }

  if (hide && typeof hide === "object") {
    for (const [condKey, condValues] of Object.entries(hide)) {
      if (!Array.isArray(condValues)) continue;
      const currentValue = params[condKey];
      if (condValues.includes(currentValue)) return false;
    }
  }

  return true;
}

export function listOperationParameters(nodeDef: DypaiNodeDefinition): DypaiParameter[] {
  return nodeDef.parameters.filter(
    (p) => p.name === "operation" && p.type === "options",
  );
}

function optionValuesFromParam(param: DypaiParameter): string[] {
  return (param.options ?? [])
    .map((o) => o.value)
    .filter((v): v is string => typeof v === "string" && v.length > 0);
}

/** Union of every operation value declared across all operation selectors. */
export function getAllOperationOptionValues(nodeDef: DypaiNodeDefinition): string[] {
  return [...new Set(listOperationParameters(nodeDef).flatMap(optionValuesFromParam))];
}

/**
 * Valid operation values for the current node params.
 * When exactly one operation selector applies (e.g. resource=Mensaje), use that
 * branch; otherwise fall back to the union of all branches.
 */
export function getOperationOptionValuesForParams(
  nodeDef: DypaiNodeDefinition,
  params: Record<string, any>,
): string[] {
  const opParams = listOperationParameters(nodeDef);
  if (opParams.length === 0) return [];

  const applicable = opParams.filter((p) => parameterApplies(p, params));
  const source = applicable.length === 1 ? applicable : opParams;
  return [...new Set(source.flatMap(optionValuesFromParam))];
}
