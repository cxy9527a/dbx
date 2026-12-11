import type { QueryResult } from "@/types/database";

export interface SqlServerErrorLogArchive {
  /** 0 = current log; 1..n = archives as numbered by sp_enumerrorlogs. */
  fileNumber: number;
  date: string;
  sizeKb: number | null;
}

export interface SqlServerErrorLogEntry {
  timestamp: string;
  process: string;
  text: string;
}

export type SqlServerErrorLogType = 1 | 2;

export const SQLSERVER_ERROR_LOG_MAX_FILE = 99;

export function sqlServerErrorLogListSql(logType: SqlServerErrorLogType = 1): string {
  if (logType !== 1 && logType !== 2) throw new Error("Unknown SQL Server error log type");
  return `EXEC master.dbo.sp_enumerrorlogs ${logType};`;
}

export function sqlServerErrorLogSql(fileNumber: number, logType: SqlServerErrorLogType = 1): string | null {
  const file = Math.trunc(fileNumber);
  if (!Number.isFinite(file) || file < 0 || file > SQLSERVER_ERROR_LOG_MAX_FILE) return null;
  if (logType !== 1 && logType !== 2) return null;
  // sp_readerrorlog signature: @p1 file number, @p2 log type (1 = server, 2 = agent).
  return `EXEC master.dbo.sp_readerrorlog ${file}, ${logType};`;
}

function toText(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}

export function parseSqlServerErrorLogArchives(result: QueryResult | null | undefined): SqlServerErrorLogArchive[] {
  return (result?.rows ?? []).map((row) => {
    const fileNumber = Number(row[0]);
    const size = row[2] === null || row[2] === undefined ? Number.NaN : Number(row[2]);
    return {
      fileNumber: Number.isFinite(fileNumber) ? Math.trunc(fileNumber) : 0,
      date: toText(row[1]),
      sizeKb: Number.isFinite(size) ? size : null,
    };
  });
}

export function parseSqlServerErrorLogEntries(result: QueryResult | null | undefined): SqlServerErrorLogEntry[] {
  return (result?.rows ?? []).map((row) => ({
    timestamp: toText(row[0]),
    process: toText(row[1]),
    text: toText(row[2]),
  }));
}

/** Client-side filter over the already-read log; keeps large logs responsive without another round trip. */
export function filterSqlServerErrorLogEntries(entries: readonly SqlServerErrorLogEntry[], filter: string): SqlServerErrorLogEntry[] {
  const needle = filter.trim().toLowerCase();
  if (!needle) return [...entries];
  return entries.filter((entry) => entry.text.toLowerCase().includes(needle) || entry.process.toLowerCase().includes(needle) || entry.timestamp.toLowerCase().includes(needle));
}
