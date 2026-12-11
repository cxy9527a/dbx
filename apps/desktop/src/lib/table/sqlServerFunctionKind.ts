import { quoteSqlString } from "@/lib/database/databaseUserAdmin";
import { tokenizeSqlSemantic } from "@/lib/sql/semantic/tokens";

export type SqlServerFunctionKind = "scalar" | "table-valued";

/** sys.objects `type` codes for user functions: FN/FS are scalar, IF/TF/FT return tables. */
export function sqlServerFunctionKindFromObjectType(objectType: string | null | undefined): SqlServerFunctionKind | null {
  const value = objectType?.trim().toUpperCase();
  if (value === "FN" || value === "FS") return "scalar";
  if (value === "IF" || value === "TF" || value === "FT") return "table-valued";
  return null;
}

/** Resolve scalar vs table-valued so the call can be wrapped in SELECT or SELECT * FROM. */
export function sqlServerFunctionKindSql(schema: string | undefined, name: string): string {
  const schemaFilter = ` AND s.name = N${quoteSqlString(schema || "dbo")}`;
  return ["SELECT o.type AS function_type, OBJECT_DEFINITION(o.object_id) AS definition", "FROM sys.objects AS o", "JOIN sys.schemas AS s ON s.schema_id = o.schema_id", `WHERE o.type IN ('FN', 'FS', 'IF', 'TF', 'FT') AND o.name = N${quoteSqlString(name)}${schemaFilter};`].join("\n");
}

// sys.parameters.has_default_value is populated for CLR routines only. Read the
// outer parameter list of the T-SQL definition, ignoring type sizes and literals.
export function sqlServerFunctionDefaultOrdinals(definition: string): Set<number> {
  const defaults = new Set<number>();
  let ordinal = 1;
  for (const token of tokenizeSqlSemantic(definition, "sqlserver")) {
    if (token.depth === 0 && token.text === ")") break;
    if (token.depth !== 1) continue;
    if (token.text === ",") ordinal++;
    if (token.text === "=") defaults.add(ordinal);
  }
  return defaults;
}
