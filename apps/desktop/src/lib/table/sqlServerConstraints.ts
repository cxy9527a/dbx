import type { ConstraintInfo, QueryResult } from "@/types/database";
import type { SqlServerConstraintBaseline, SqlServerConstraintChange, SqlServerConstraintDefinition } from "./tableStructureEditorSql";

export interface SqlServerConstraintDraft {
  identity: string;
  baseline?: SqlServerConstraintBaseline;
  changes: (SqlServerConstraintChange & { id: string })[];
}

export interface SqlServerConstraintForm {
  id: string;
  identity: string;
  baseline?: SqlServerConstraintBaseline;
  original: SqlServerConstraintChange["original"];
  target: SqlServerConstraintDefinition;
}

const literal = (value: string) => `N'${value.replace(/'/g, "''")}'`;

function tableReference(schema: string, table: string) {
  return schema ? `QUOTENAME(${literal(schema)}) + N'.' + QUOTENAME(${literal(table)})` : `QUOTENAME(${literal(table)})`;
}

export function sqlServerCreateTargetSql(schema: string, table: string) {
  return `SELECT DB_NAME(), OBJECT_ID(${tableReference(schema, table)})`;
}

/** Read exact key columns as individual rows. The list facet joins them with commas for display. */
export function sqlServerConstraintCatalogSql(schema: string, table: string, name?: string) {
  const tableRef = tableReference(schema, table);
  return `SELECT DB_NAME(), SCHEMA_NAME(t.schema_id), t.name, t.object_id, CONVERT(char(23), t.modify_date, 121),
    c.name, o.object_id, RTRIM(o.type), cc.definition, ic.key_ordinal,
    CASE WHEN EXISTS (SELECT 1 FROM sys.extended_properties ep WHERE ep.class = 1 AND ep.major_id = o.object_id) THEN 0
      WHEN cc.is_disabled = 0 AND cc.is_not_trusted = 0 AND cc.is_not_for_replication = 0 THEN 1
      WHEN i.type = 2 AND i.is_disabled = 0 AND i.is_padded = 0 AND i.fill_factor = 0 AND i.ignore_dup_key = 0
        AND i.allow_row_locks = 1 AND i.allow_page_locks = 1 AND fg.is_default = 1 AND st.no_recompute = 0
        AND NOT EXISTS (SELECT 1 FROM sys.index_columns k WHERE k.object_id = i.object_id AND k.index_id = i.index_id AND (k.is_descending_key = 1 OR k.is_included_column = 1))
        AND NOT EXISTS (SELECT 1 FROM sys.partitions p WHERE p.object_id = i.object_id AND p.index_id = i.index_id AND p.data_compression <> 0)
        AND NOT EXISTS (SELECT 1 FROM sys.extended_properties ep WHERE ep.class = 7 AND ep.major_id = i.object_id AND ep.minor_id = i.index_id)
      THEN 1 ELSE 0 END,
    CASE WHEN EXISTS (SELECT 1 FROM sys.foreign_keys fk WHERE fk.referenced_object_id = t.object_id AND fk.key_index_id = i.index_id) THEN 1 ELSE 0 END
    FROM sys.tables t JOIN sys.columns c ON c.object_id = t.object_id
    LEFT JOIN sys.objects o ON o.parent_object_id = t.object_id AND o.name = ${name === undefined ? "NULL" : literal(name)} AND o.type IN ('C','UQ')
    LEFT JOIN sys.check_constraints cc ON cc.object_id = o.object_id
    LEFT JOIN sys.key_constraints kc ON kc.object_id = o.object_id
    LEFT JOIN sys.indexes i ON i.object_id = t.object_id AND i.index_id = kc.unique_index_id
    LEFT JOIN sys.filegroups fg ON fg.data_space_id = i.data_space_id
    LEFT JOIN sys.stats st ON st.object_id = i.object_id AND st.stats_id = i.index_id
    LEFT JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.column_id = c.column_id
    WHERE t.object_id = OBJECT_ID(${tableRef}, N'U') AND t.is_ms_shipped = 0 ORDER BY c.column_id`;
}

export function readSqlServerConstraintCatalog(result: QueryResult, database: string, schema: string, table: string, info?: ConstraintInfo) {
  const row = result.rows[0];
  if (result.truncated || result.has_more || !row || row[0] !== database || typeof row[1] !== "string" || (schema && row[1] !== schema) || row[2] !== table || !Number.isInteger(row[3]) || typeof row[4] !== "string" || !row[4]) {
    throw new Error("The SQL Server table could not be verified. Refresh its metadata.");
  }
  const columns = result.rows.map((entry) => {
    if (typeof entry[5] !== "string" || !entry[5]) throw new Error("Incomplete SQL Server column metadata.");
    return entry[5];
  });
  const baseline: SqlServerConstraintBaseline = { database, schema: row[1], tableName: table, tableId: Number(row[3]), modified: row[4], columns };
  let original: SqlServerConstraintChange["original"] = null;
  if (info) {
    let definition: SqlServerConstraintDefinition;
    const stale = "Constraint metadata changed. Refresh the table definition.";
    if (!Number.isInteger(row[6])) throw new Error(stale);
    if (row[7] === "C" && info.constraint_type === "CHECK" && typeof row[8] === "string" && row[8] && row[8] === info.definition) {
      definition = { kind: "check", name: info.name, expression: row[8] };
    } else if (row[7] === "UQ" && info.constraint_type === "UNIQUE") {
      const keys = result.rows
        .filter((entry) => Number(entry[9]) > 0)
        .sort((a, b) => Number(a[9]) - Number(b[9]))
        .map((entry) => String(entry[5]));
      if (!keys.length || keys.join(",") !== info.columns.join(",")) throw new Error(stale);
      definition = { kind: "unique", name: info.name, columns: keys };
    } else throw new Error(stale);
    original = { definition, objectId: Number(row[6]), rebuildable: Number(row[10]) === 1, referenced: Number(row[11]) === 1 };
  }
  return { baseline, original };
}

/** Only committed form edits enter the structure draft. Reopening a form edits a copy. */
export function stageSqlServerConstraint(draft: SqlServerConstraintDraft | undefined, form: SqlServerConstraintForm, target: SqlServerConstraintDefinition | null): SqlServerConstraintDraft | undefined {
  const changes = (draft?.changes || []).filter((item) => item.id !== form.id);
  if (JSON.stringify(form.original?.definition ?? null) !== JSON.stringify(target)) changes.push({ id: form.id, original: form.original, target });
  return changes.length ? { identity: form.identity, baseline: form.baseline, changes } : undefined;
}
