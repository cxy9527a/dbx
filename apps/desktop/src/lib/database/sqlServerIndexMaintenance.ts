import type { QueryResult } from "@/types/database";
import { quoteTableIdentifier } from "@/lib/table/tableSelectSql";

export interface SqlServerIndexRow {
  schemaName: string;
  tableName: string;
  indexId: number;
  indexName: string;
  typeDesc: string;
  fragmentationPercent: number;
  pageCount: number;
}

export type SqlServerIndexAction = "REBUILD" | "REORGANIZE" | "UPDATE_STATISTICS";

/** Below this page count SSMS guidance is to ignore fragmentation. */
export const SQLSERVER_INDEX_SMALL_TABLE_PAGES = 1000;
export const SQLSERVER_INDEX_REORGANIZE_LIMIT = 30;

function quoteLiteral(value: string): string {
  return `N'${value.replace(/'/g, "''")}'`;
}

export function sqlServerIndexFragmentationSql(schema: string | undefined, table: string): string {
  const qualified = [schema, table]
    .filter((part): part is string => !!part)
    .map((part) => quoteTableIdentifier("sqlserver", part))
    .join(".");
  // A NULL object_id means every object to the DMV. Only pass IDs of matching catalog rows.
  return [
    "SELECT s.name AS schema_name, o.name AS table_name, i.index_id, i.name AS index_name, i.type_desc,",
    "       ps.avg_fragmentation_in_percent AS fragmentation_percent, ps.page_count",
    "FROM sys.tables AS o",
    "CROSS APPLY sys.dm_db_index_physical_stats(DB_ID(), o.object_id, NULL, NULL, 'LIMITED') AS ps",
    "JOIN sys.indexes AS i ON i.object_id = o.object_id AND i.index_id = ps.index_id",
    "JOIN sys.schemas AS s ON s.schema_id = o.schema_id",
    `WHERE i.name IS NOT NULL AND o.object_id = OBJECT_ID(${quoteLiteral(qualified)})`,
    "ORDER BY ps.avg_fragmentation_in_percent DESC, ps.page_count DESC;",
  ].join("\n");
}

export function parseSqlServerIndexRows(result: QueryResult | null | undefined): SqlServerIndexRow[] {
  return (result?.rows ?? []).map((row) => {
    const number = (value: unknown) => {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : 0;
    };
    return {
      schemaName: row[0] === null || row[0] === undefined ? "" : String(row[0]),
      tableName: row[1] === null || row[1] === undefined ? "" : String(row[1]),
      indexId: Math.trunc(number(row[2])),
      indexName: row[3] === null || row[3] === undefined ? "" : String(row[3]),
      typeDesc: row[4] === null || row[4] === undefined ? "" : String(row[4]),
      fragmentationPercent: Math.round(number(row[5]) * 100) / 100,
      pageCount: Math.trunc(number(row[6])),
    };
  });
}

/** SSMS maintenance guidance: rebuild above 30%, reorganize 5–30%, ignore small tables. */
export function sqlServerIndexRecommendation(row: Pick<SqlServerIndexRow, "fragmentationPercent" | "pageCount">): SqlServerIndexAction | null {
  if (row.pageCount < SQLSERVER_INDEX_SMALL_TABLE_PAGES) return null;
  if (row.fragmentationPercent > SQLSERVER_INDEX_REORGANIZE_LIMIT) return "REBUILD";
  if (row.fragmentationPercent >= 5) return "REORGANIZE";
  return null;
}

export function buildSqlServerIndexMaintenanceSql(row: SqlServerIndexRow, action: SqlServerIndexAction): string | null {
  if (!row.indexName.trim() || !row.tableName.trim()) return null;
  const table = [row.schemaName, row.tableName]
    .filter(Boolean)
    .map((part) => quoteTableIdentifier("sqlserver", part))
    .join(".");
  const index = quoteTableIdentifier("sqlserver", row.indexName);
  if (action === "UPDATE_STATISTICS") {
    const statisticsName = quoteTableIdentifier("sqlserver", row.indexName);
    return `UPDATE STATISTICS ${table} ${statisticsName};`;
  }
  if (action === "REBUILD") return `ALTER INDEX ${index} ON ${table} REBUILD;`;
  return `ALTER INDEX ${index} ON ${table} REORGANIZE;`;
}
