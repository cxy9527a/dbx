import { describe, expect, expectTypeOf, it } from "vitest";
import { BackendErrorException } from "@/lib/backend/errorUtils";
import type { QueryResult } from "@/types/database";
import {
  IncompleteQueryStoreResult,
  isSqlServerQueryStoreUnavailableError,
  parseSqlServerQueryStorePlanTimeline,
  parseSqlServerQueryStoreRegressions,
  parseSqlServerQueryStoreStatus,
  parseSqlServerQueryStoreTopQueries,
  sqlServerQueryStorePlanTimelineSql,
  sqlServerQueryStoreRegressionsSql,
  sqlServerQueryStoreStatusSql,
  sqlServerQueryStoreTopQueriesSql,
} from "@/lib/database/sqlServerQueryStore";

const end = "2026-09-05T12:30:00.1234567";
const statusColumns = ["actual_state_desc", "readonly_reason", "current_storage_size_mb", "max_storage_size_mb", "query_capture_mode_desc", "interval_length_minutes", "as_of_utc"];
const topColumns = ["query_id", "query_sql_text", "executions", "avg_cpu_ms", "avg_duration_ms", "max_duration_ms", "first_seen", "last_seen", "plan_count"];
const regressionColumns = ["query_id", "query_sql_text", "recent_avg_ms", "prior_avg_ms", "recent_executions", "prior_executions", "increase_ms"];
const timelineColumns = ["plan_id", "interval_id", "start_utc", "end_utc", "is_recent", "executions", "avg_duration_ms"];
const maxId = "9223372036854775807";

function result(columns: string[], rows: QueryResult["rows"]): QueryResult {
  return { columns, rows, affected_rows: 0, execution_time_ms: 0 };
}

describe("SQL Server Query Store", () => {
  it("reads status on the 2016 catalog, including nullable settings and a server-clock anchor", () => {
    expect(sqlServerQueryStoreStatusSql()).toContain("FROM sys.database_query_store_options;");
    expect(sqlServerQueryStoreStatusSql()).not.toMatch(/wait_stats/i);
    expect(parseSqlServerQueryStoreStatus(result(statusColumns, [["READ_WRITE", 0, 5, 100, "AUTO", 60, end]]))).toEqual({
      state: "READ_WRITE",
      readonlyReason: 0,
      currentStorageMb: 5,
      maxStorageMb: 100,
      captureMode: "AUTO",
      intervalMinutes: 60,
      asOfUtc: end,
    });
    expect(parseSqlServerQueryStoreStatus(result(statusColumns, [["OFF", null, null, 100, null, null, end]]))).toMatchObject({ state: "OFF", readonlyReason: null, intervalMinutes: null });
    expect(() => parseSqlServerQueryStoreStatus(result(statusColumns, []))).toThrow(IncompleteQueryStoreResult);
  });

  it("preserves CPU ranking, plan counts, rounded timings and bounded lookbacks", () => {
    for (const [input, hours] of [
      [24, 24],
      [0, 1],
      [999, 168],
      [NaN, 24],
      [7.5, 7],
    ]) {
      expect(sqlServerQueryStoreTopQueriesSql(input)).toContain(`DATEADD(HOUR, -${hours}, SYSUTCDATETIME())`);
    }
    expect(sqlServerQueryStoreTopQueriesSql(24)).toContain("ORDER BY avg_cpu_ms DESC;");
    expect(sqlServerQueryStoreTopQueriesSql(24)).toContain("COUNT(DISTINCT p.plan_id) AS plan_count");
    const [top] = parseSqlServerQueryStoreTopQueries(result(topColumns, [["12", "SELECT 1", 5, "12.345", 45.678, 900.001, "2026-09-05 06:00:00.000", "2026-09-05 07:00:00.000", 2]]));
    expect(top).toEqual({ queryId: "12", text: "SELECT 1", executions: 5, avgCpuMs: 12.35, avgDurationMs: 45.68, maxDurationMs: 900, firstSeen: "2026-09-05 06:00:00.000", lastSeen: "2026-09-05 07:00:00.000", planCount: 2 });
    expectTypeOf(top.queryId).toEqualTypeOf<string>();
  });

  it.each([1, 24, 168])("uses adjacent %i-hour windows with the same boundary in the report and timeline", (h) => {
    const time = `CONVERT(datetime2(7), '${end}', 126)`;
    for (const sql of [sqlServerQueryStoreRegressionsSql(h, end), sqlServerQueryStorePlanTimelineSql(maxId, h, "regressions", end)]) {
      expect(sql).toContain(`i.start_time >= DATEADD(HOUR, -${h}, ${time})`);
      expect(sql).toContain(`i.start_time >= DATEADD(HOUR, -${2 * h}, ${time})`);
      expect(sql).toContain(`i.start_time < ${time}`);
      expect(sql).toContain("rs.execution_type = 0");
      expect(sql).toContain("SUM(rs.avg_duration * rs.count_executions) / NULLIF(SUM(rs.count_executions), 0) / 1000.0");
      expect(sql).not.toMatch(/last_execution_time|\b(?:ALTER|EXEC|UPDATE|DELETE|INSERT|MERGE)\b/i);
    }
    expect(sqlServerQueryStoreRegressionsSql(h, end)).toContain("c.recent_avg_ms > c.prior_avg_ms");
    expect(sqlServerQueryStorePlanTimelineSql(maxId, h, "cpu", end)).not.toContain("execution_type = 0");
    expect(sqlServerQueryStorePlanTimelineSql(maxId, h, "cpu", end)).toContain(`p.query_id = CONVERT(bigint, '${maxId}')`);
  });

  it("keeps adjacent bigint identities and counts exact across parsing and drilldown", () => {
    const ids = ["9007199254740992", "9007199254740993"];
    const top = parseSqlServerQueryStoreTopQueries(
      result(
        topColumns,
        ids.map((id) => [id, "SELECT 1", 1, 1, 1, 1, "first", "last", 1]),
      ),
    );
    const regressions = parseSqlServerQueryStoreRegressions(
      result(
        regressionColumns,
        ids.map((id) => [id, "SELECT 1", 2.0001, 2, maxId, "4", 0.0001]),
      ),
    );
    const plan = parseSqlServerQueryStorePlanTimeline(
      result(
        timelineColumns,
        ids.map((id) => [id, maxId, "start", "end", 1, maxId, 2.5]),
      ),
    );
    expect(top.map((q) => q.queryId)).toEqual(ids);
    expect(regressions.map((q) => q.queryId)).toEqual(ids);
    expect(regressions[0]).toMatchObject({ recentAvgMs: 2.0001, priorAvgMs: 2, recentExecutions: maxId, priorExecutions: 4, increaseMs: 0.0001 });
    expect(plan.map((p) => p.planId)).toEqual(ids);
    expect(plan[0]).toMatchObject({ intervalId: maxId, recent: true, executions: maxId, avgDurationMs: 2.5 });
    expectTypeOf(regressions[0].queryId).toEqualTypeOf<string>();
    expectTypeOf(plan[0].planId).toEqualTypeOf<string>();
    expectTypeOf(plan[0].intervalId).toEqualTypeOf<string>();
    for (const id of ids) expect(sqlServerQueryStorePlanTimelineSql(id, 24, "cpu", end)).toContain(`'${id}'`);
  });

  it("accepts only validated numeric IDs and server timestamps in generated SQL", () => {
    for (const id of ["", "-1", "1.2", "1e3", "9223372036854775808", "1' OR '1'='1", "1\n2"]) {
      expect(() => sqlServerQueryStorePlanTimelineSql(id, 1, "cpu", end)).toThrow();
    }
    expect(() => sqlServerQueryStoreRegressionsSql(1, `${end}'`)).toThrow();
    expect(() => parseSqlServerQueryStoreRegressions(result(regressionColumns, [[2 ** 53, "sql", 2, 1, 1, 1, 1]]))).toThrow();
  });

  it("accepts empty complete reports and rejects missing, truncated, failed or malformed responses", () => {
    for (const [parse, columns] of [
      [parseSqlServerQueryStoreTopQueries, topColumns],
      [parseSqlServerQueryStoreRegressions, regressionColumns],
      [parseSqlServerQueryStorePlanTimeline, timelineColumns],
    ] as const) {
      const empty = result(columns, []);
      expect(parse(empty)).toEqual([]);
      for (const incomplete of [
        null,
        undefined,
        result([], []),
        result([...columns].reverse(), []),
        result(columns, [["1"]]),
        { ...empty, truncated: true },
        { ...empty, has_more: true },
        { ...empty, page_has_more: true },
        { ...empty, large_value_cells: [{ row_index: 0, column_index: 1, original_bytes: 3000 }] },
      ]) {
        expect(() => parse(incomplete)).toThrow(IncompleteQueryStoreResult);
      }
      expect(() => parse({ ...empty, execution_error: true })).toThrow(BackendErrorException);
      expect(() => parse({ ...empty, execution_error: true, rows: [["permission denied"]] })).toThrow("permission denied");
    }
    expect(() => parseSqlServerQueryStoreRegressions(result(regressionColumns, [["1", "q", null, 1, 1, 1, 1]]))).toThrow();
  });

  it("recognizes missing catalog objects without misclassifying permission failures", () => {
    for (const catalog of ["sys.database_query_store_options", "sys.query_store_plan"]) {
      expect(isSqlServerQueryStoreUnavailableError(`Invalid object name '${catalog}'.`)).toBe(true);
      expect(isSqlServerQueryStoreUnavailableError(`SELECT permission denied on '${catalog}'.`)).toBe(false);
    }
    expect(isSqlServerQueryStoreUnavailableError("Login failed for user 'x'.")).toBe(false);
    expect(isSqlServerQueryStoreUnavailableError(null)).toBe(false);
  });
});
