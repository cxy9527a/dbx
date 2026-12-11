import type { QueryResult } from "@/types/database";

export interface SqlServerFileIoStat {
  databaseName: string;
  fileName: string;
  physicalName: string;
  reads: number;
  writes: number;
  bytesRead: number;
  bytesWritten: number;
  avgReadMs: number;
  avgWriteMs: number;
}

export interface SqlServerCachedQuery {
  text: string;
  executions: number;
  totalCpuMs: number;
  avgCpuMs: number;
  avgDurationMs: number;
  avgLogicalReads: number;
  lastExecution: string;
}

export interface SqlServerWaitStat {
  waitType: string;
  waitingTasks: number;
  waitMs: number;
  maxWaitMs: number;
  avgWaitMs: number;
}

function text(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}

function number(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function rounded(value: unknown): number {
  return Math.round(number(value) * 100) / 100;
}

export function sqlServerFileIoStatsSql(): string {
  return [
    "SELECT DB_NAME(vfs.database_id) AS database_name, mf.name AS file_name, mf.physical_name,",
    "       vfs.num_of_reads, vfs.num_of_writes, vfs.num_of_bytes_read, vfs.num_of_bytes_written,",
    "       CASE WHEN vfs.num_of_reads = 0 THEN 0 ELSE vfs.io_stall_read_ms * 1.0 / vfs.num_of_reads END AS avg_read_ms,",
    "       CASE WHEN vfs.num_of_writes = 0 THEN 0 ELSE vfs.io_stall_write_ms * 1.0 / vfs.num_of_writes END AS avg_write_ms",
    "FROM sys.dm_io_virtual_file_stats(NULL, NULL) AS vfs",
    "JOIN sys.master_files AS mf ON mf.database_id = vfs.database_id AND mf.file_id = vfs.file_id",
    "ORDER BY (vfs.io_stall_read_ms + vfs.io_stall_write_ms) DESC;",
  ].join("\n");
}

export function sqlServerTopCachedQueriesSql(): string {
  return [
    "SELECT TOP (20) LEFT(qt.text, 4000) AS query_text, qs.execution_count,",
    "       qs.total_worker_time / 1000.0 AS total_cpu_ms,",
    "       qs.total_worker_time / NULLIF(qs.execution_count, 0) / 1000.0 AS avg_cpu_ms,",
    "       qs.total_elapsed_time / NULLIF(qs.execution_count, 0) / 1000.0 AS avg_duration_ms,",
    "       qs.total_logical_reads / NULLIF(qs.execution_count, 0) AS avg_logical_reads,",
    "       CONVERT(varchar(23), qs.last_execution_time, 121) AS last_execution",
    "FROM sys.dm_exec_query_stats AS qs",
    "CROSS APPLY sys.dm_exec_sql_text(qs.sql_handle) AS qt",
    "ORDER BY qs.total_worker_time DESC;",
  ].join("\n");
}

export function sqlServerWaitStatsSql(): string {
  return [
    "SELECT TOP (10) wait_type, waiting_tasks_count, wait_time_ms, max_wait_time_ms,",
    "       CASE WHEN waiting_tasks_count = 0 THEN 0 ELSE wait_time_ms * 1.0 / waiting_tasks_count END AS avg_wait_ms",
    "FROM sys.dm_os_wait_stats",
    "WHERE wait_type NOT LIKE N'SLEEP%' AND wait_type NOT LIKE N'BROKER%' AND wait_type NOT LIKE N'XE%'",
    "  AND wait_type NOT LIKE N'LAZYWRITER%' AND wait_type NOT LIKE N'SQLTRACE%'",
    "  AND wait_type NOT LIKE N'CHECKPOINT_QUEUE' AND wait_type NOT LIKE N'DIRTY_PAGE%'",
    "  AND wait_type NOT LIKE N'CLR_AUTO_EVENT' AND wait_type NOT LIKE N'CLR_MANUAL_EVENT'",
    "ORDER BY wait_time_ms DESC;",
  ].join("\n");
}

export function parseSqlServerFileIoStats(result: QueryResult | null | undefined): SqlServerFileIoStat[] {
  return (result?.rows ?? []).map((row) => ({
    databaseName: text(row[0]),
    fileName: text(row[1]),
    physicalName: text(row[2]),
    reads: Math.trunc(number(row[3])),
    writes: Math.trunc(number(row[4])),
    bytesRead: Math.trunc(number(row[5])),
    bytesWritten: Math.trunc(number(row[6])),
    avgReadMs: rounded(row[7]),
    avgWriteMs: rounded(row[8]),
  }));
}

export function parseSqlServerTopCachedQueries(result: QueryResult | null | undefined): SqlServerCachedQuery[] {
  return (result?.rows ?? []).map((row) => ({
    text: text(row[0]),
    executions: Math.trunc(number(row[1])),
    totalCpuMs: rounded(row[2]),
    avgCpuMs: rounded(row[3]),
    avgDurationMs: rounded(row[4]),
    avgLogicalReads: rounded(row[5]),
    lastExecution: text(row[6]),
  }));
}

export function parseSqlServerWaitStats(result: QueryResult | null | undefined): SqlServerWaitStat[] {
  return (result?.rows ?? []).map((row) => ({
    waitType: text(row[0]),
    waitingTasks: Math.trunc(number(row[1])),
    waitMs: Math.trunc(number(row[2])),
    maxWaitMs: Math.trunc(number(row[3])),
    avgWaitMs: rounded(row[4]),
  }));
}
