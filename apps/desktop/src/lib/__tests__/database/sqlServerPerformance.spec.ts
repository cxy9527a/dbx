// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { readSqlServerDeadlocks, sqlServerDeadlockGraph, sqlServerDeadlocksSql } from "@/lib/database/sqlServerDeadlocks";
import type { QueryResult } from "@/types/database";
import { parseSqlServerFileIoStats, parseSqlServerTopCachedQueries, parseSqlServerWaitStats, sqlServerFileIoStatsSql, sqlServerTopCachedQueriesSql, sqlServerWaitStatsSql } from "@/lib/database/sqlServerPerformance";

function result(rows: unknown[][]): QueryResult {
  return { columns: [], rows, affected_rows: 0, execution_time_ms: 0 };
}

describe("SQL Server performance overview", () => {
  it("builds DMV queries", () => {
    expect(sqlServerFileIoStatsSql()).toContain("sys.dm_io_virtual_file_stats(NULL, NULL)");
    expect(sqlServerFileIoStatsSql()).toContain("JOIN sys.master_files");
    expect(sqlServerTopCachedQueriesSql()).toContain("sys.dm_exec_query_stats");
    expect(sqlServerTopCachedQueriesSql()).toContain("ORDER BY qs.total_worker_time DESC");
    expect(sqlServerWaitStatsSql()).toContain("sys.dm_os_wait_stats");
    expect(sqlServerWaitStatsSql()).toContain("NOT LIKE N'SLEEP%'");
  });

  it("distinguishes an empty ring, an unavailable target and a partial deadlock snapshot", () => {
    const columns = ["available", "ring_truncated", "event_time", "graph"];
    const snapshot = (rows: unknown[][]) => ({ ...result(rows), columns });
    expect(sqlServerDeadlocksSql).toContain('event[@name="xml_deadlock_report"]');
    expect(readSqlServerDeadlocks(snapshot([[1, 0, null, null]]))).toEqual({ available: true, ringTruncated: false, events: [] });
    expect(readSqlServerDeadlocks(snapshot([[0, null, null, null]])).available).toBe(false);
    const one = snapshot([["1", "1", "2026-12-11T06:00:00.123Z", "<deadlock />"]]);
    expect(readSqlServerDeadlocks(one)).toMatchObject({ ringTruncated: true, events: [{ xml: "<deadlock />" }] });
    expect(() => readSqlServerDeadlocks({ ...one, has_more: true })).toThrow();
    expect(() => readSqlServerDeadlocks(snapshot([[1, 0, "2026-12-11T06:00:00Z", null]]))).toThrow();
  });

  it("maps two resource waits to their owners and marks the selected victim", () => {
    const xml = `<deadlock><victim-list><victimProcess id="p2"/></victim-list>
      <process-list><process id="p1" spid="51"/><process id="p2" spid="52"/></process-list>
      <resource-list><keylock objectname="dbo.First" indexname="PK_First"><owner-list><owner id="p1" mode="X"/></owner-list><waiter-list><waiter id="p2" mode="S"/></waiter-list></keylock>
      <pagelock id="page2"><owner-list><owner id="p2" mode="X"/></owner-list><waiter-list><waiter id="p1" mode="U"/></waiter-list></pagelock></resource-list></deadlock>`;
    const edges = sqlServerDeadlockGraph(xml);
    expect(edges).toHaveLength(2);
    expect(edges?.[0]).toMatchObject({ waiting: { spid: "52", victim: true }, holding: { spid: "51", victim: false }, resource: "dbo.First", index: "PK_First", requested: "S", held: "X" });
    expect(edges?.[1]).toMatchObject({ waiting: { spid: "51" }, holding: { spid: "52", victim: true }, resource: "page2", requested: "U" });
    expect(sqlServerDeadlockGraph(xml.replace('owner id="p1"', 'owner id="unidentified"'))).toBeUndefined();
    expect(sqlServerDeadlockGraph("<deadlock />")).toBeUndefined();
  });

  it("parses file I/O rows with latency rounding", () => {
    expect(parseSqlServerFileIoStats(result([["ERP", "ERP", "D:\\data\\ERP.mdf", 1200, 340, 734003200, 20971520, "1.2345", 0.5]]))).toEqual([
      { databaseName: "ERP", fileName: "ERP", physicalName: "D:\\data\\ERP.mdf", reads: 1200, writes: 340, bytesRead: 734003200, bytesWritten: 20971520, avgReadMs: 1.23, avgWriteMs: 0.5 },
    ]);
    expect(parseSqlServerFileIoStats(null)).toEqual([]);
  });

  it("parses cached queries and wait stats", () => {
    expect(parseSqlServerTopCachedQueries(result([["SELECT 1", 42, "900.125", "21.431", 55.5, "3.75", "2026-12-10 07:00:00.000"]]))).toEqual([
      { text: "SELECT 1", executions: 42, totalCpuMs: 900.13, avgCpuMs: 21.43, avgDurationMs: 55.5, avgLogicalReads: 3.75, lastExecution: "2026-12-10 07:00:00.000" },
    ]);
    expect(parseSqlServerWaitStats(result([["PAGEIOLATCH_SH", 10, 5000, 900, "500.005"]]))).toEqual([{ waitType: "PAGEIOLATCH_SH", waitingTasks: 10, waitMs: 5000, maxWaitMs: 900, avgWaitMs: 500.01 }]);
  });
});
