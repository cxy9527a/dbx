import { describe, expect, it } from "vitest";
import type { QueryResult } from "@/types/database";
import { filterSqlServerErrorLogEntries, parseSqlServerErrorLogArchives, parseSqlServerErrorLogEntries, sqlServerErrorLogListSql, sqlServerErrorLogSql } from "@/lib/database/sqlServerErrorLog";

function result(rows: unknown[][]): QueryResult {
  return { columns: [], rows, affected_rows: 0, execution_time_ms: 0 };
}

describe("SQL Server error logs", () => {
  it("builds the archive list and entry statements", () => {
    expect(sqlServerErrorLogListSql()).toBe("EXEC master.dbo.sp_enumerrorlogs 1;");
    expect(sqlServerErrorLogListSql(2)).toBe("EXEC master.dbo.sp_enumerrorlogs 2;");
    expect(sqlServerErrorLogSql(0)).toBe("EXEC master.dbo.sp_readerrorlog 0, 1;");
    expect(sqlServerErrorLogSql(3, 2)).toBe("EXEC master.dbo.sp_readerrorlog 3, 2;");
  });

  it("rejects out-of-range file numbers and log types", () => {
    expect(sqlServerErrorLogSql(-1)).toBeNull();
    expect(sqlServerErrorLogSql(100)).toBeNull();
    expect(sqlServerErrorLogSql(Number.NaN)).toBeNull();
    expect(sqlServerErrorLogSql(1, 3 as 1)).toBeNull();
  });

  it("parses archive rows by position", () => {
    expect(
      parseSqlServerErrorLogArchives(
        result([
          [0, "12/10/2026 06:00:00", 5120],
          [1, "12/03/2026 06:00:00", null],
        ]),
      ),
    ).toEqual([
      { fileNumber: 0, date: "12/10/2026 06:00:00", sizeKb: 5120 },
      { fileNumber: 1, date: "12/03/2026 06:00:00", sizeKb: null },
    ]);
    expect(parseSqlServerErrorLogArchives(null)).toEqual([]);
  });

  it("parses entry rows and filters case-insensitively", () => {
    const entries = parseSqlServerErrorLogEntries(
      result([
        ["2026-12-10 06:01:00.10", "spid52", "Starting up database 'ERP'."],
        ["2026-12-10 06:02:00.10", "Logon", "Login failed for user 'sa'. Reason: Password did not match."],
      ]),
    );
    expect(entries[1]).toEqual({ timestamp: "2026-12-10 06:02:00.10", process: "Logon", text: "Login failed for user 'sa'. Reason: Password did not match." });
    expect(filterSqlServerErrorLogEntries(entries, "PASSWORD")).toHaveLength(1);
    expect(filterSqlServerErrorLogEntries(entries, "  erp ")).toHaveLength(1);
    expect(filterSqlServerErrorLogEntries(entries, "")).toHaveLength(2);
    expect(filterSqlServerErrorLogEntries(entries, "spid52")).toHaveLength(1);
    expect(filterSqlServerErrorLogEntries(entries, "missing")).toHaveLength(0);
  });
});
