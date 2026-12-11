import { describe, expect, it } from "vitest";
import type { QueryResult } from "@/types/database";
import { buildSqlServerIndexMaintenanceSql, parseSqlServerIndexRows, sqlServerIndexFragmentationSql, sqlServerIndexRecommendation } from "@/lib/database/sqlServerIndexMaintenance";

function result(rows: unknown[][]): QueryResult {
  return { columns: [], rows, affected_rows: 0, execution_time_ms: 0 };
}

describe("SQL Server index maintenance", () => {
  it("builds a LIMITED fragmentation query for the selected table", () => {
    const sql = sqlServerIndexFragmentationSql("dbo", "Orders");
    expect(sql).toContain("FROM sys.tables AS o");
    expect(sql).toContain("CROSS APPLY sys.dm_db_index_physical_stats(DB_ID(), o.object_id, NULL, NULL, 'LIMITED')");
    expect(sql).toContain("WHERE i.name IS NOT NULL AND o.object_id = OBJECT_ID(N'[dbo].[Orders]')");
    expect(sql).toContain("ORDER BY ps.avg_fragmentation_in_percent DESC");
    expect(sqlServerIndexFragmentationSql(undefined, "Order's")).toContain("OBJECT_ID(N'[Order''s]')");
  });

  it("parses rows and rounds fragmentation", () => {
    expect(parseSqlServerIndexRows(result([["dbo", "Orders", 2, "IX_Orders_Date", "NONCLUSTERED", 42.555, 12000]]))).toEqual([{ schemaName: "dbo", tableName: "Orders", indexId: 2, indexName: "IX_Orders_Date", typeDesc: "NONCLUSTERED", fragmentationPercent: 42.56, pageCount: 12000 }]);
    expect(parseSqlServerIndexRows(null)).toEqual([]);
  });

  it("recommends rebuild, reorganize or nothing using SSMS thresholds", () => {
    expect(sqlServerIndexRecommendation({ fragmentationPercent: 45, pageCount: 5000 })).toBe("REBUILD");
    expect(sqlServerIndexRecommendation({ fragmentationPercent: 12, pageCount: 5000 })).toBe("REORGANIZE");
    expect(sqlServerIndexRecommendation({ fragmentationPercent: 90, pageCount: 500 })).toBeNull();
    expect(sqlServerIndexRecommendation({ fragmentationPercent: 4.9, pageCount: 5000 })).toBeNull();
  });

  it("builds rebuild, reorganize and update-statistics statements with quoting", () => {
    const row = { schemaName: "dbo", tableName: "Ord]ers", indexId: 1, indexName: "IX_When", typeDesc: "NONCLUSTERED", fragmentationPercent: 50, pageCount: 9000 };
    expect(buildSqlServerIndexMaintenanceSql(row, "REBUILD")).toBe("ALTER INDEX [IX_When] ON [dbo].[Ord]]ers] REBUILD;");
    expect(buildSqlServerIndexMaintenanceSql(row, "REORGANIZE")).toBe("ALTER INDEX [IX_When] ON [dbo].[Ord]]ers] REORGANIZE;");
    expect(buildSqlServerIndexMaintenanceSql(row, "UPDATE_STATISTICS")).toBe("UPDATE STATISTICS [dbo].[Ord]]ers] [IX_When];");
    expect(buildSqlServerIndexMaintenanceSql({ ...row, indexName: " " }, "REBUILD")).toBeNull();
  });
});
