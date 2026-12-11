import { describe, expect, it } from "vitest";
import { buildSqlServerSelectTopRowsSql, SQLSERVER_EDIT_TOP_ROW_OPTIONS, SQLSERVER_SELECT_TOP_ROW_OPTIONS, sqlServerEditTopRowsPageLimit } from "@/lib/table/sqlServerTopRows";

describe("sqlServerTopRows", () => {
  it("builds a bounded TOP select for a quoted table name", () => {
    expect(buildSqlServerSelectTopRowsSql("[dbo].[orders]", 1000)).toBe("SELECT TOP 1000 *\nFROM [dbo].[orders]");
  });

  it("keeps the requested limit for every menu option", () => {
    for (const limit of SQLSERVER_SELECT_TOP_ROW_OPTIONS) {
      expect(buildSqlServerSelectTopRowsSql("[dbo].[t]", limit)).toBe(`SELECT TOP ${limit} *\nFROM [dbo].[t]`);
    }
  });

  it("falls back to the shared default when the limit is not usable", () => {
    expect(buildSqlServerSelectTopRowsSql("[dbo].[t]", 0)).toBe("SELECT TOP 100 *\nFROM [dbo].[t]");
    expect(buildSqlServerSelectTopRowsSql("[dbo].[t]", -5)).toBe("SELECT TOP 100 *\nFROM [dbo].[t]");
    expect(buildSqlServerSelectTopRowsSql("[dbo].[t]", Number.NaN)).toBe("SELECT TOP 100 *\nFROM [dbo].[t]");
  });

  it("floors fractional limits like SSMS integer row counts", () => {
    expect(buildSqlServerSelectTopRowsSql("[dbo].[t]", 99.9)).toBe("SELECT TOP 99 *\nFROM [dbo].[t]");
  });

  it("normalizes edit-page sizes and rejects unusable values", () => {
    for (const limit of SQLSERVER_EDIT_TOP_ROW_OPTIONS) {
      expect(sqlServerEditTopRowsPageLimit(limit)).toBe(limit);
    }
    expect(sqlServerEditTopRowsPageLimit(200.7)).toBe(200);
    expect(sqlServerEditTopRowsPageLimit(0)).toBe(100);
  });
});
