import { describe, expect, it } from "vitest";
import { resolveProcessListDriver } from "@/lib/database/processListDrivers";
import { buildSqlServerKillSessionSql, buildSqlServerLockDetailsSql, isSqlServerProcessListCompatibilityError, mapSqlServerProcessRows, SQLSERVER_PROCESS_LIST_LEGACY_SQL, SQLSERVER_PROCESS_LIST_SQL, validSqlServerSessionId } from "@/lib/database/sqlServerProcessList";

function result(columns: string[], rows: unknown[][]) {
  return { columns, rows } as never;
}

describe("SQL Server process list", () => {
  it("registers the SQL Server panel with an instance-scoped, dedicated session", () => {
    const driver = resolveProcessListDriver("sqlserver");
    expect(driver).toMatchObject({ listSql: SQLSERVER_PROCESS_LIST_SQL, database: "master", ownSessionSql: "SELECT @@SPID", useClientSession: true, productionGuardScope: "connection", supportsBatchTerminate: false });
    expect(driver?.buildCancelQuerySql).toBeUndefined();
  });

  it("maps sessions by column name and keeps a blocked session readable", () => {
    const mapped = mapSqlServerProcessRows(
      result(
        ["id", "user_name", "host", "database_name", "status", "program_name", "command", "wait_type", "wait_ms", "blocking_session_id", "elapsed_seconds", "cpu_ms", "logical_reads", "query_text"],
        [
          [62, "app", "web01", "shop", "running", "dbx", "SELECT", "LCK_M_X", 12000, 55, 42, 318, 9087, "UPDATE dbo.Orders SET Status = 1"],
          [55, "dba", "web02", "shop", "running", "dbx", "UPDATE", null, null, 0, 7, 12, 300, "BEGIN TRAN"],
          [66, "app", null, null, "sleeping", null, null, null, null, null, 3, null, null, null],
        ],
      ),
    );
    expect(mapped).toHaveLength(3);
    expect(mapped[0]).toMatchObject({ id: 62, user: "app", db: "shop", wait: "LCK_M_X (12000 ms)", blockedBy: 55, time: 42, cpu: 318, reads: 9087 });
    expect(mapped[1]).toMatchObject({ id: 55, blockedBy: null, wait: null });
    expect(mapped[2]).toMatchObject({ id: 66, host: "", app: null, query: null, cpu: null, reads: null });
  });

  it("keeps the legacy list compatible with the same column mapping", () => {
    expect(SQLSERVER_PROCESS_LIST_LEGACY_SQL).not.toContain("sys.dm_exec_sessions");
    expect(SQLSERVER_PROCESS_LIST_LEGACY_SQL).toContain("master.dbo.sysprocesses");
    expect(SQLSERVER_PROCESS_LIST_SQL).toContain("sys.dm_exec_sessions");
    expect(SQLSERVER_PROCESS_LIST_SQL).toContain("blocking_session_id");
    const mapped = mapSqlServerProcessRows(
      result(
        ["id", "user_name", "host", "database_name", "status", "program_name", "command", "wait_type", "wait_ms", "blocking_session_id", "elapsed_seconds", "cpu_ms", "logical_reads", "query_text"],
        [[51, "sa", "srv", "master", "sleeping", "SQLQuery", "AWAITING COMMAND", null, null, 0, 3, 5, 20, null]],
      ),
    );
    expect(mapped[0]).toMatchObject({ id: 51, user: "sa", blockedBy: null });
  });

  it("falls back to sysprocesses only when the DMVs are missing", () => {
    expect(isSqlServerProcessListCompatibilityError(new Error("Invalid object name 'sys.dm_exec_sessions'."))).toBe(true);
    expect(isSqlServerProcessListCompatibilityError(new Error("Invalid object name 'sys.dm_exec_requests'."))).toBe(true);
    expect(isSqlServerProcessListCompatibilityError(new Error("The VIEW SERVER STATE permission was denied"))).toBe(false);
    expect(isSqlServerProcessListCompatibilityError(new Error("Invalid object name 'dbo.Orders'."))).toBe(false);
    expect(isSqlServerProcessListCompatibilityError("connection reset")).toBe(false);
  });

  it("only builds KILL for a real session id", () => {
    expect(buildSqlServerKillSessionSql(62)).toBe("KILL 62");
    expect(buildSqlServerKillSessionSql("55")).toBe("KILL 55");
    expect(validSqlServerSessionId(1)).toBe(1);
    expect(validSqlServerSessionId(32767)).toBe(32767);
    for (const invalid of [0, -1, 32768, 1.5, Number.NaN, true, "", "0x3e", "62; DROP TABLE x", null, undefined]) {
      expect(validSqlServerSessionId(invalid)).toBeNull();
      expect(() => buildSqlServerKillSessionSql(invalid)).toThrow();
    }
  });

  it("bounds the blocking chain and keeps the selected session as its root", () => {
    const sql = buildSqlServerLockDetailsSql({ id: 62 } as never);
    expect(sql).toContain("WHERE s.session_id = 62");
    expect(sql).toContain("JOIN sys.dm_exec_sessions AS blocker ON blocker.session_id = r.blocking_session_id");
    expect(sql).toContain("LEFT JOIN sys.dm_exec_requests AS r ON r.session_id = c.session_id");
    expect(sql).toContain("c.depth < 32");
    expect(sql).toContain("ORDER BY c.depth");
    expect(sql).not.toContain("KILL");
    expect(sql).not.toContain("DELETE");
    expect(() => buildSqlServerLockDetailsSql({ id: "62 OR 1=1" } as never)).toThrow();
  });
});
