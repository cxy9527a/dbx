import type { QueryResult } from "@/types/database";
import type { ProcessRow } from "@/lib/database/processListDrivers";

/**
 * SQL Server session and blocking-chain helpers. Pure and framework-free so they
 * can be unit-tested without a live instance; `ProcessListPanel` supplies the
 * transport and confirmation flow.
 */

export const SQLSERVER_PROCESS_LIST_SQL = `SELECT s.session_id AS id,
       s.login_name AS user_name,
       s.host_name AS host,
       DB_NAME(COALESCE(r.database_id, s.database_id)) AS database_name,
       s.status AS status,
       s.program_name AS program_name,
       r.command AS command,
       r.wait_type AS wait_type,
       r.wait_time AS wait_ms,
       r.blocking_session_id AS blocking_session_id,
       s.total_elapsed_time / 1000 AS elapsed_seconds,
       r.cpu_time AS cpu_ms,
       r.logical_reads AS logical_reads,
       SUBSTRING(t.text, (r.statement_start_offset / 2) + 1,
                 ((CASE r.statement_end_offset WHEN -1 THEN DATALENGTH(t.text) ELSE r.statement_end_offset END - r.statement_start_offset) / 2) + 1) AS query_text
FROM sys.dm_exec_sessions AS s
LEFT JOIN sys.dm_exec_requests AS r ON r.session_id = s.session_id
OUTER APPLY sys.dm_exec_sql_text(r.sql_handle) AS t
WHERE s.is_user_process = 1
ORDER BY s.session_id;`;

/** SQL Server 2000 has no DMVs; `sysprocesses` is the only server-wide session list. */
export const SQLSERVER_PROCESS_LIST_LEGACY_SQL = `SELECT spid AS id,
       RTRIM(loginame) AS user_name,
       RTRIM(hostname) AS host,
       DB_NAME(dbid) AS database_name,
       status AS status,
       RTRIM(program_name) AS program_name,
       cmd AS command,
       lastwaittype AS wait_type,
       CONVERT(bigint, waittime) AS wait_ms,
       blocked AS blocking_session_id,
       DATEDIFF(second, login_time, GETDATE()) AS elapsed_seconds,
       CONVERT(bigint, cpu) AS cpu_ms,
       CONVERT(bigint, physical_io) AS logical_reads,
       NULL AS query_text
FROM master.dbo.sysprocesses
WHERE spid >= 50 AND ecid = 0
ORDER BY spid;`;

/** The fallback is only safe when the DMVs are absent, not for permission or transport failures. */
export function isSqlServerProcessListCompatibilityError(error: unknown): boolean {
  const message = (error instanceof Error ? error.message : String(error ?? "")).toLowerCase();
  return message.includes("invalid object name") && (message.includes("sys.dm_exec_sessions") || message.includes("sys.dm_exec_requests"));
}

function columnIndex(columns: string[], name: string): number {
  const target = name.toLowerCase();
  return columns.findIndex((column) => column.toLowerCase() === target);
}

function text(cell: unknown): string | null {
  if (cell === null || cell === undefined) return null;
  const value = String(cell).trim();
  return value.length ? value : null;
}

function number(cell: unknown): number | null {
  if (typeof cell !== "number" && !(typeof cell === "string" && /^-?\d+$/.test(cell))) return null;
  const value = Number(cell);
  return Number.isFinite(value) ? value : null;
}

/** Server session ids are positive and fit in a small integer; anything else never reaches KILL. */
export function validSqlServerSessionId(value: unknown): number | null {
  const id = number(value);
  return id !== null && Number.isSafeInteger(id) && id >= 1 && id <= 32767 ? id : null;
}

export function buildSqlServerKillSessionSql(value: unknown): string {
  const id = validSqlServerSessionId(value);
  if (id === null) throw new Error("Invalid SQL Server session id");
  return `KILL ${id}`;
}

/**
 * Walk the blocking chain from the selected session up to the head blocker. Depth is
 * bounded so a corruption or cycle in the DMV cannot spin the server.
 */
export function buildSqlServerLockDetailsSql(row: ProcessRow): string {
  const id = validSqlServerSessionId(row.id);
  if (id === null) throw new Error("Invalid SQL Server session id");
  return `WITH dbx_blocking_chain AS (
  SELECT s.session_id, 0 AS depth FROM sys.dm_exec_sessions AS s WHERE s.session_id = ${id}
  UNION ALL
  SELECT blocker.session_id, c.depth + 1
  FROM dbx_blocking_chain AS c
  JOIN sys.dm_exec_requests AS r ON r.session_id = c.session_id
  JOIN sys.dm_exec_sessions AS blocker ON blocker.session_id = r.blocking_session_id
  WHERE c.depth < 32 AND blocker.session_id <> c.session_id
)
SELECT c.session_id AS id, r.blocking_session_id, c.depth,
       r.wait_type, r.wait_time AS wait_ms, r.wait_resource,
       DB_NAME(s.database_id) AS database_name, t.text AS query_text
FROM dbx_blocking_chain AS c
JOIN sys.dm_exec_sessions AS s ON s.session_id = c.session_id
LEFT JOIN sys.dm_exec_requests AS r ON r.session_id = c.session_id
OUTER APPLY sys.dm_exec_sql_text(r.sql_handle) AS t
ORDER BY c.depth;`;
}

export function mapSqlServerProcessRows(result: QueryResult | null | undefined): ProcessRow[] {
  if (!result?.rows?.length) return [];
  const columns = result.columns ?? [];
  const index = {
    id: columnIndex(columns, "id"),
    user: columnIndex(columns, "user_name"),
    host: columnIndex(columns, "host"),
    db: columnIndex(columns, "database_name"),
    state: columnIndex(columns, "status"),
    app: columnIndex(columns, "program_name"),
    command: columnIndex(columns, "command"),
    waitType: columnIndex(columns, "wait_type"),
    waitMs: columnIndex(columns, "wait_ms"),
    blockedBy: columnIndex(columns, "blocking_session_id"),
    elapsed: columnIndex(columns, "elapsed_seconds"),
    cpu: columnIndex(columns, "cpu_ms"),
    reads: columnIndex(columns, "logical_reads"),
    query: columnIndex(columns, "query_text"),
  };
  const cell = (row: unknown[], at: number) => (at >= 0 ? row[at] : null);
  const rows: ProcessRow[] = [];
  for (const row of result.rows) {
    if (!Array.isArray(row)) continue;
    const id = validSqlServerSessionId(cell(row, index.id));
    if (id === null) continue;
    const waitType = text(cell(row, index.waitType));
    const waitMs = number(cell(row, index.waitMs));
    const blockedBy = number(cell(row, index.blockedBy));
    rows.push({
      id,
      user: text(cell(row, index.user)) ?? "",
      host: text(cell(row, index.host)) ?? "",
      db: text(cell(row, index.db)),
      state: text(cell(row, index.state)),
      app: text(cell(row, index.app)),
      command: text(cell(row, index.command)),
      wait: waitType ? `${waitType}${waitMs ? ` (${Math.round(waitMs)} ms)` : ""}` : null,
      blockedBy: blockedBy !== null && blockedBy > 0 ? blockedBy : null,
      time: number(cell(row, index.elapsed)) ?? 0,
      cpu: number(cell(row, index.cpu)),
      reads: number(cell(row, index.reads)),
      query: text(cell(row, index.query)),
    });
  }
  return rows;
}
