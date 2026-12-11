import { buildSelectStarWithLimitSql } from "@/lib/sql/sqlDialectSelectLimit";
import { normalizeResultPageSize } from "@/lib/dataGrid/paginationPageSize";

/** Row counts offered by the SQL Server table "Select top N" menu (SSMS defaults to 1000). */
export const SQLSERVER_SELECT_TOP_ROW_OPTIONS = [100, 1000, 10000] as const;

/** Page sizes offered by "Edit top N rows"; the data tab pages and edits in place. */
export const SQLSERVER_EDIT_TOP_ROW_OPTIONS = [200, 1000] as const;

/**
 * SSMS parity: "Select Top 1000 Rows" opens a query tab with a bounded SELECT.
 * `qualifiedTable` must already be quoted for SQL Server.
 */
export function buildSqlServerSelectTopRowsSql(qualifiedTable: string, limit: number): string {
  return buildSelectStarWithLimitSql(qualifiedTable, limit, "sqlserver");
}

/** Clamp the edit-page size with the shared grid page-size rules (1..1,000,000). */
export function sqlServerEditTopRowsPageLimit(limit: number): number {
  return normalizeResultPageSize(limit);
}
