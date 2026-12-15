import { Sql } from "postgres";

/**
 * Operadores soportados en filtros de base de datos.
 * Exportado para que el MCP y la UI puedan consultarlos.
 */
export const FILTER_OPERATORS = [
  "eq", "equal",
  "neq", "not_equal",
  "gt", "gte", "lt", "lte",
  "ilike", "like",
  "is_null", "not_null",
  "contains", "contained_by",
  "overlaps",
  "in",
  "not",
  "fts", "plfts", "phfts",
] as const;

export type FilterOperator = (typeof FILTER_OPERATORS)[number];

export interface FilterCondition {
  /** Column name (canonical). Also accepts 'field' as alias for compatibility. */
  column?: string;
  /** Alias for column — accepted for compatibility with filter node conventions. */
  field?: string;
  operator?: string;
  value?: any;
  /** OR group: array of filter conditions joined with OR instead of AND. */
  or?: FilterCondition[];
}

/**
 * Construye una cláusula WHERE de forma segura usando el driver nativo de postgres.js.
 * Acepta tanto `column` como `field` en cada filtro para compatibilidad.
 */
export const buildWhereClause = (sql: Sql, filters: FilterCondition[]) => {
  if (!filters || !Array.isArray(filters) || filters.length === 0) {
    return sql``;
  }

  const conditions = filters.map((f, index) => {
    // Handle OR groups
    if (f.or && Array.isArray(f.or) && f.or.length > 0) {
      const orConditions = f.or.map((orFilter, orIdx) => {
        const orCol = orFilter.column || orFilter.field;
        if (!orCol) throw new Error(`OR filter at index ${index}[${orIdx}] is missing 'column'.`);
        const col = sql(orCol);
        const op = (orFilter.operator || "eq") as FilterOperator;
        const val = orFilter.value;
        switch (op) {
          case "eq": case "equal": return sql`${col} = ${val}`;
          case "neq": case "not_equal": return sql`${col} != ${val}`;
          case "gt": return sql`${col} > ${val}`;
          case "gte": return sql`${col} >= ${val}`;
          case "lt": return sql`${col} < ${val}`;
          case "lte": return sql`${col} <= ${val}`;
          case "ilike": case "like": {
            const p = String(val).includes("%") ? String(val) : `%${val}%`;
            return sql`${col} ILIKE ${p}`;
          }
          case "is_null": return sql`${col} IS NULL`;
          case "not_null": return sql`${col} IS NOT NULL`;
          case "in":
            if (Array.isArray(val)) return sql`${col} IN ${sql(val)}`;
            return sql`${col} = ${val}`;
          default: return sql`${col} = ${val}`;
        }
      });
      const orCombined = orConditions.reduce((acc, curr) => sql`${acc} OR ${curr}`);
      const prefix = index === 0 ? sql` WHERE ` : sql` AND `;
      return sql`${prefix} (${orCombined})`;
    }

    const columnName = f.column || f.field;
    if (!columnName) {
      throw new Error(
        `Filter at index ${index} is missing 'column' property. ` +
        `Received: ${JSON.stringify(f)}. ` +
        `Expected format: { column: "name", operator: "eq", value: "..." }`
      );
    }

    const column = sql(columnName);
    const op = (f.operator || "eq") as FilterOperator;
    const value = f.value;

    const prefix = index === 0 ? sql` WHERE ` : sql` AND `;

    switch (op) {
      case "eq":
      case "equal":
        return sql`${prefix} ${column} = ${value}`;
      case "neq":
      case "not_equal":
        return sql`${prefix} ${column} != ${value}`;
      case "gt":
        return sql`${prefix} ${column} > ${value}`;
      case "gte":
        return sql`${prefix} ${column} >= ${value}`;
      case "lt":
        return sql`${prefix} ${column} < ${value}`;
      case "lte":
        return sql`${prefix} ${column} <= ${value}`;
      case "ilike":
      case "like":
        const pattern = String(value).includes("%") ? String(value) : `%${value}%`;
        return sql`${prefix} ${column} ILIKE ${pattern}`;
      case "is_null":
        return sql`${prefix} ${column} IS NULL`;
      case "not_null":
        return sql`${prefix} ${column} IS NOT NULL`;
      case "contains":
        return sql`${prefix} ${value} = ANY(${column})`;
      case "array_contains":
        return sql`${prefix} ${column} @> ${value}`;
      case "contained_by":
        return sql`${prefix} ${column} <@ ${value}`;
      case "overlaps":
        return sql`${prefix} ${column} && ${value}`;
      case "in":
        if (Array.isArray(value)) {
          return sql`${prefix} ${column} IN ${sql(value)}`;
        }
        return sql`${prefix} ${column} = ${value}`;
      case "not":
        // Negate: { column, operator: "not", value: { operator: "eq", value: "x" } }
        if (value && typeof value === "object" && value.operator) {
          const innerOp = value.operator;
          const innerVal = value.value;
          switch (innerOp) {
            case "eq": return sql`${prefix} ${column} != ${innerVal}`;
            case "is_null": return sql`${prefix} ${column} IS NOT NULL`;
            case "like":
            case "ilike": {
              const p = String(innerVal).includes("%") ? String(innerVal) : `%${innerVal}%`;
              return sql`${prefix} ${column} NOT ILIKE ${p}`;
            }
            case "in":
              if (Array.isArray(innerVal)) {
                return sql`${prefix} ${column} NOT IN ${sql(innerVal)}`;
              }
              return sql`${prefix} ${column} != ${innerVal}`;
            default: return sql`${prefix} NOT (${column} = ${innerVal})`;
          }
        }
        return sql`${prefix} ${column} != ${value}`;
      case "fts":
        return sql`${prefix} to_tsvector('spanish', ${column}) @@ plainto_tsquery('spanish', ${value})`;
      case "plfts":
        return sql`${prefix} to_tsvector('spanish', ${column}) @@ plainto_tsquery('spanish', ${value})`;
      case "phfts":
        return sql`${prefix} to_tsvector('spanish', ${column}) @@ phraseto_tsquery('spanish', ${value})`;
      default:
        return sql`${prefix} ${column} = ${value}`;
    }
  });

  return conditions.reduce((acc, curr) => sql`${acc} ${curr}`);
};

/**
 * Schemas internos del engine que los tenants no deben acceder.
 * Estos contienen datos del sistema: credenciales, endpoints, api_keys, auth, storage.
 */
const BLOCKED_SCHEMAS = new Set([
  "system",
  "auth",
  "storage",
  "extensions",
  "pg_catalog",
  "information_schema",
  "pg_toast",
]);

/**
 * Formatea identificadores de tabla (schema.table) de forma segura.
 * Valida que el schema no sea uno interno del engine.
 */
export const getTableRef = (sql: Sql, schema: string, table: string) => {
  const normalizedSchema = schema.toLowerCase().trim();
  if (BLOCKED_SCHEMAS.has(normalizedSchema)) {
    throw new Error(`Access to schema "${schema}" is not allowed.`);
  }
  // Validar que no contengan caracteres peligrosos (solo alfanuméricos y _)
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(schema)) {
    throw new Error(`Invalid schema name: "${schema}".`);
  }
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(table)) {
    throw new Error(`Invalid table name: "${table}".`);
  }
  // sql() con "schema.table" genera "schema","table" (coma) → syntax error.
  // Pasar cada identificador por separado y unirlos con punto explícito.
  return sql`${sql(schema)}.${sql(table)}`;
};

/** Best-effort table name from SQL when node config has no table_name. */
export const inferTableNameFromSql = (query?: string): string | undefined => {
  if (!query) return undefined;
  // An identifier, plain or "quoted" (auth."user"); the schema part is optional.
  const id = String.raw`(?:"[^"]+"|[a-zA-Z_][\w$]*)`;
  const rel = String.raw`(${id}(?:\s*\.\s*${id})?)`;
  const patterns = [
    new RegExp(String.raw`\bINSERT\s+INTO\s+(?:ONLY\s+)?${rel}`, "i"),
    new RegExp(String.raw`\bUPDATE\s+(?:ONLY\s+)?${rel}`, "i"),
    new RegExp(String.raw`\bDELETE\s+FROM\s+(?:ONLY\s+)?${rel}`, "i"),
    new RegExp(String.raw`\bFROM\s+(?:ONLY\s+)?${rel}`, "i"),
  ];
  for (const pattern of patterns) {
    const match = query.match(pattern);
    if (match?.[1]) return match[1].replace(/\s+/g, "").replace(/"/g, "");
  }
  return undefined;
};

export const getSafeQueryPreview = (query: string, maxLength = 160): string => {
  const compact = query.replace(/\s+/g, " ").trim();
  if (compact.length <= maxLength) return compact;
  return `${compact.slice(0, maxLength - 3)}...`;
};

export const normalizeDatabaseErrorMessage = (
  errorMessage: string,
  options: {
    operation?: string;
    table?: string;
    schema?: string;
    query?: string;
  } = {}
): string => {
  // Avoid the misleading literal "unknown" when no table was passed.
  // The previous fallback produced messages like
  //   "The operation on 'unknown' references a record..."
  // which read as if "unknown" was a real value the workflow received,
  // confusing both humans and downstream LLM agents debugging the run.
  const configuredTable = options.table;
  const inferredTable =
    (!configuredTable || configuredTable === "unknown") && options.query
      ? inferTableNameFromSql(options.query)
      : undefined;
  const tableName =
    inferredTable || configuredTable || "(no table specified in node config)";
  const schemaName = options.schema || "public";
  let friendly = errorMessage;

  const relationMatch = errorMessage.match(/relation ["']?([^"']+)["']? does not exist/i);
  if (relationMatch) {
    const relation = relationMatch[1];
    friendly = `Table or view '${relation}' does not exist. Verify the table name and selected schema.`;
  } else {
    const columnMatch = errorMessage.match(/column ["']?([^"']+)["']? does not exist/i);
    if (columnMatch) {
      friendly = `Column '${columnMatch[1]}' does not exist in '${tableName}'. Check the column names used in the operation.`;
    } else if (/syntax error at or near/i.test(errorMessage)) {
      const near = errorMessage.match(/syntax error at or near ["']?([^"']+)["']?/i)?.[1];
      friendly = near
        ? `SQL syntax error near '${near}'.`
        : "SQL query has a syntax error.";
    } else if (/invalid input syntax for type/i.test(errorMessage)) {
      const typeMatch = errorMessage.match(/invalid input syntax for type ([a-zA-Z0-9_ ]+)/i)?.[1]?.trim();
      friendly = typeMatch
        ? `One of the values does not match the expected type (${typeMatch}) in '${tableName}'.`
        : `One of the values does not match the expected type in '${tableName}'.`;
    } else if (/permission denied/i.test(errorMessage)) {
      // A schema-qualified name (auth.user) already says where it is: no "public." in front.
      const qualified = tableName.includes(".") ? tableName : `${schemaName}.${tableName}`;
      friendly = /^auth\./i.test(qualified)
        ? `No permission to change '${qualified}': the sign-in tables (auth.*) are read-only for the app's SQL. Change users through the admin users API (/api/v0/admin/users) instead.`
        : `No permission to access '${qualified}'. Check your database policies or permissions.`;
    } else if (/violates unique constraint/i.test(errorMessage)) {
      friendly = `Duplicate record in '${tableName}'. A value that must be unique already exists.`;
    } else if (/violates not-null constraint/i.test(errorMessage)) {
      friendly = `Required field missing when operating on '${tableName}'. Ensure all required fields have a value.`;
    } else if (/violates foreign key constraint/i.test(errorMessage)) {
      friendly = `Foreign key violation: the operation on '${tableName}' references an id that does not exist in the referenced table. This is usually a missing or wrong id in the request payload, not a workflow bug.`;
    } else if (/canceling statement due to statement timeout/i.test(errorMessage)) {
      friendly = `Query on '${tableName}' timed out. Add a WHERE filter or LIMIT, or index the columns it scans.`;
    } else if (/could not determine data type of parameter/i.test(errorMessage)) {
      friendly = "One of the query parameters has no valid type. Check the placeholders and values sent.";
    } else if (/Query too large|Query demasiado grande/i.test(errorMessage)) {
      friendly = "Query is too large. Reduce its size or split it into smaller steps.";
    } else if (/Query no permitida/i.test(errorMessage)) {
      friendly = "Query not allowed. Only SELECT, INSERT, UPDATE, DELETE and WITH are accepted.";
    }
  }

  if (options.operation === "custom_query" && options.query) {
    return `${friendly} Query: ${getSafeQueryPreview(options.query)}`;
  }

  return friendly;
};

/**
 * Sanitiza un objeto para uso seguro con postgres.js:
 * - Elimina claves con valor `undefined` (postgres.js las rechaza).
 * - Aplica trim a strings (elimina espacios al inicio/final).
 * - Preserva strings vacíos (`""`); solo elimina espacios al inicio/final.
 *   Para tratar vacío como SQL NULL, usar NULLIF en SQL o omitir la clave.
 *
 * La coerción de tipos (string→number, string→boolean, etc.) se delega
 * a PostgreSQL, que la realiza automáticamente según el tipo de columna.
 */
export const stripUndefined = (obj: Record<string, any>): Record<string, any> =>
  Object.fromEntries(
    Object.entries(obj)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => {
        if (typeof v !== "string") return [k, v];
        return [k, v.trim()];
      })
  );
