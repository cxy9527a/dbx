import { BackendErrorException } from "@/lib/backend/errorUtils";
import type { QueryResult } from "@/types/database";

export interface SqlServerQueryStoreStatus {
  state: string;
  readonlyReason: number | null;
  currentStorageMb: number | null;
  maxStorageMb: number | null;
  captureMode: string;
  intervalMinutes: number | null;
  asOfUtc: string;
}

export interface SqlServerQueryStoreTopQuery {
  queryId: string;
  text: string;
  executions: number | string;
  avgCpuMs: number;
  avgDurationMs: number;
  maxDurationMs: number;
  firstSeen: string;
  lastSeen: string;
  planCount: number;
}

export interface SqlServerQueryStoreRegression {
  queryId: string;
  text: string;
  recentAvgMs: number;
  priorAvgMs: number;
  recentExecutions: number | string;
  priorExecutions: number | string;
  increaseMs: number;
}

export interface SqlServerQueryStorePlanInterval {
  planId: string;
  intervalId: string;
  startUtc: string;
  endUtc: string;
  recent: boolean;
  executions: number | string;
  avgDurationMs: number;
}

export const SQLSERVER_QUERY_STORE_LOOKBACK_HOURS = [1, 24, 168] as const;
export type QueryStoreReport = "cpu" | "regressions";

export class IncompleteQueryStoreResult extends Error {
  constructor() {
    super("Incomplete Query Store result");
  }
}

function boundedHours(hours: number): number {
  return Number.isFinite(hours) ? Math.min(Math.max(Math.trunc(hours), 1), 168) : 24;
}

function bigintText(value: unknown): string {
  if (typeof value !== "string" && !Number.isSafeInteger(value)) throw new IncompleteQueryStoreResult();
  const text = String(value);
  if (!/^(0|[1-9]\d{0,18})$/.test(text) || BigInt(text) > 9223372036854775807n) throw new IncompleteQueryStoreResult();
  return text;
}

function utcTimestamp(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,7})?$/.test(value)) throw new IncompleteQueryStoreResult();
  return value;
}

function reportTime(asOfUtc?: string): string {
  return asOfUtc === undefined ? "SYSUTCDATETIME()" : `CONVERT(datetime2(7), '${utcTimestamp(asOfUtc)}', 126)`;
}

const weightedDurationMs = "SUM(rs.avg_duration * rs.count_executions) / NULLIF(SUM(rs.count_executions), 0) / 1000.0";

export function sqlServerQueryStoreStatusSql(): string {
  return `SELECT actual_state_desc, readonly_reason, current_storage_size_mb, max_storage_size_mb,
       query_capture_mode_desc, interval_length_minutes, CONVERT(varchar(27), SYSUTCDATETIME(), 126) AS as_of_utc
FROM sys.database_query_store_options;`;
}

export function sqlServerQueryStoreTopQueriesSql(lookbackHours: number, asOfUtc?: string): string {
  const end = reportTime(asOfUtc);
  return `SELECT TOP (50) CONVERT(varchar(20), q.query_id) AS query_id, LEFT(qt.query_sql_text, 4000) AS query_sql_text,
       CONVERT(varchar(20), SUM(rs.count_executions)) AS executions,
       SUM(rs.avg_cpu_time * rs.count_executions) / NULLIF(SUM(rs.count_executions), 0) / 1000.0 AS avg_cpu_ms,
       ${weightedDurationMs} AS avg_duration_ms,
       MAX(rs.max_duration) / 1000.0 AS max_duration_ms,
       CONVERT(varchar(23), MIN(rs.first_execution_time), 121) AS first_seen,
       CONVERT(varchar(23), MAX(rs.last_execution_time), 121) AS last_seen,
       COUNT(DISTINCT p.plan_id) AS plan_count
FROM sys.query_store_runtime_stats AS rs
JOIN sys.query_store_plan AS p ON p.plan_id = rs.plan_id
JOIN sys.query_store_query AS q ON q.query_id = p.query_id
JOIN sys.query_store_query_text AS qt ON qt.query_text_id = q.query_text_id
WHERE rs.last_execution_time >= DATEADD(HOUR, -${boundedHours(lookbackHours)}, ${end}) AND rs.first_execution_time <= ${end}
GROUP BY q.query_id, LEFT(qt.query_sql_text, 4000)
ORDER BY avg_cpu_ms DESC;`;
}

export function sqlServerQueryStoreRegressionsSql(lookbackHours: number, asOfUtc: string): string {
  const hours = boundedHours(lookbackHours);
  const end = reportTime(asOfUtc);
  return `WITH window_stats AS (
  SELECT p.query_id, bucket.is_recent, SUM(rs.count_executions) AS executions,
         ${weightedDurationMs} AS avg_ms
  FROM sys.query_store_runtime_stats AS rs
  JOIN sys.query_store_plan AS p ON p.plan_id = rs.plan_id
  JOIN sys.query_store_runtime_stats_interval AS i ON i.runtime_stats_interval_id = rs.runtime_stats_interval_id
  CROSS APPLY (VALUES (CASE WHEN i.start_time >= DATEADD(HOUR, -${hours}, ${end}) THEN 1 ELSE 0 END)) AS bucket(is_recent)
  WHERE rs.execution_type = 0 AND i.start_time >= DATEADD(HOUR, -${2 * hours}, ${end}) AND i.start_time < ${end}
  GROUP BY p.query_id, bucket.is_recent
), compared AS (
  SELECT query_id, MAX(CASE WHEN is_recent = 1 THEN avg_ms END) AS recent_avg_ms,
         MAX(CASE WHEN is_recent = 0 THEN avg_ms END) AS prior_avg_ms,
         MAX(CASE WHEN is_recent = 1 THEN executions END) AS recent_executions,
         MAX(CASE WHEN is_recent = 0 THEN executions END) AS prior_executions
  FROM window_stats
  GROUP BY query_id
)
SELECT TOP (50) CONVERT(varchar(20), c.query_id) AS query_id, LEFT(qt.query_sql_text, 4000) AS query_sql_text,
       c.recent_avg_ms, c.prior_avg_ms, CONVERT(varchar(20), c.recent_executions) AS recent_executions,
       CONVERT(varchar(20), c.prior_executions) AS prior_executions, c.recent_avg_ms - c.prior_avg_ms AS increase_ms
FROM compared AS c
JOIN sys.query_store_query AS q ON q.query_id = c.query_id
JOIN sys.query_store_query_text AS qt ON qt.query_text_id = q.query_text_id
WHERE c.recent_avg_ms > c.prior_avg_ms
ORDER BY increase_ms DESC, c.query_id;`;
}

export function sqlServerQueryStorePlanTimelineSql(queryId: string, lookbackHours: number, report: QueryStoreReport, asOfUtc: string): string {
  const hours = boundedHours(lookbackHours);
  const end = reportTime(asOfUtc);
  const recentStart = `DATEADD(HOUR, -${hours}, ${end})`;
  // CPU includes all outcomes in overlapping intervals. The regression drilldown reproduces both comparison buckets.
  const intervals = report === "regressions" ? `rs.execution_type = 0 AND i.start_time >= DATEADD(HOUR, -${2 * hours}, ${end})` : `i.end_time > ${recentStart}`;
  return `SELECT CONVERT(varchar(20), p.plan_id) AS plan_id, CONVERT(varchar(20), i.runtime_stats_interval_id) AS interval_id,
       CONVERT(varchar(23), SWITCHOFFSET(i.start_time, '+00:00'), 121) AS start_utc,
       CONVERT(varchar(23), SWITCHOFFSET(i.end_time, '+00:00'), 121) AS end_utc,
       CASE WHEN i.start_time >= ${recentStart} THEN 1 ELSE 0 END AS is_recent,
       CONVERT(varchar(20), SUM(rs.count_executions)) AS executions, ${weightedDurationMs} AS avg_duration_ms
FROM sys.query_store_runtime_stats AS rs
JOIN sys.query_store_plan AS p ON p.plan_id = rs.plan_id
JOIN sys.query_store_runtime_stats_interval AS i ON i.runtime_stats_interval_id = rs.runtime_stats_interval_id
WHERE p.query_id = CONVERT(bigint, '${bigintText(queryId)}') AND ${intervals} AND i.start_time < ${end}
GROUP BY p.plan_id, i.runtime_stats_interval_id, i.start_time, i.end_time
ORDER BY i.start_time, i.runtime_stats_interval_id, p.plan_id;`;
}

type Result = QueryResult | null | undefined;

function completeRows(result: Result, columns: string[]): QueryResult["rows"] {
  if (result?.error) throw new BackendErrorException(result.error);
  if (result?.execution_error) {
    const detail = result.rows?.[0];
    throw new BackendErrorException(detail?.length === 1 ? detail[0] : undefined);
  }
  if (!result || result.truncated || result.has_more || result.page_has_more || result.large_value_cells?.length) throw new IncompleteQueryStoreResult();
  if (!Array.isArray(result.columns) || result.columns.length !== columns.length || columns.some((name, i) => result.columns[i] !== name)) throw new IncompleteQueryStoreResult();
  if (!Array.isArray(result.rows) || result.rows.some((row) => !Array.isArray(row) || row.length !== columns.length)) throw new IncompleteQueryStoreResult();
  return result.rows;
}

function text(value: unknown): string {
  if (typeof value !== "string") throw new IncompleteQueryStoreResult();
  return value;
}

function metric(value: unknown): number {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) throw new IncompleteQueryStoreResult();
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) throw new IncompleteQueryStoreResult();
  return parsed;
}

function executions(value: unknown): string | number {
  const exact = bigintText(value);
  const parsed = Number(exact);
  return Number.isSafeInteger(parsed) ? parsed : exact;
}

export function parseSqlServerQueryStoreStatus(result: Result): SqlServerQueryStoreStatus {
  const rows = completeRows(result, ["actual_state_desc", "readonly_reason", "current_storage_size_mb", "max_storage_size_mb", "query_capture_mode_desc", "interval_length_minutes", "as_of_utc"]);
  if (rows.length !== 1 || !rows[0][0]) throw new IncompleteQueryStoreResult();
  const [state, reason, current, max, capture, interval, asOf] = rows[0];
  const optional = (value: unknown) => (value === null ? null : metric(value));
  return { state: text(state), readonlyReason: optional(reason), currentStorageMb: optional(current), maxStorageMb: optional(max), captureMode: text(capture ?? ""), intervalMinutes: optional(interval), asOfUtc: utcTimestamp(asOf) };
}

export function parseSqlServerQueryStoreTopQueries(result: Result): SqlServerQueryStoreTopQuery[] {
  const rows = completeRows(result, ["query_id", "query_sql_text", "executions", "avg_cpu_ms", "avg_duration_ms", "max_duration_ms", "first_seen", "last_seen", "plan_count"]);
  const rounded = (value: unknown) => Math.round(metric(value) * 100) / 100;
  return rows.map(([id, sql, count, cpu, avg, max, first, last, plans]) => ({
    queryId: bigintText(id),
    text: text(sql),
    executions: executions(count),
    avgCpuMs: rounded(cpu),
    avgDurationMs: rounded(avg),
    maxDurationMs: rounded(max),
    firstSeen: text(first),
    lastSeen: text(last),
    planCount: metric(plans),
  }));
}

export function parseSqlServerQueryStoreRegressions(result: Result): SqlServerQueryStoreRegression[] {
  const rows = completeRows(result, ["query_id", "query_sql_text", "recent_avg_ms", "prior_avg_ms", "recent_executions", "prior_executions", "increase_ms"]);
  return rows.map(([id, sql, recent, prior, recentCount, priorCount, increase]) => ({
    queryId: bigintText(id),
    text: text(sql),
    recentAvgMs: metric(recent),
    priorAvgMs: metric(prior),
    recentExecutions: executions(recentCount),
    priorExecutions: executions(priorCount),
    increaseMs: metric(increase),
  }));
}

export function parseSqlServerQueryStorePlanTimeline(result: Result): SqlServerQueryStorePlanInterval[] {
  const rows = completeRows(result, ["plan_id", "interval_id", "start_utc", "end_utc", "is_recent", "executions", "avg_duration_ms"]);
  return rows.map(([id, interval, start, end, recent, count, avg]) => {
    const bucket = metric(recent);
    if (bucket !== 0 && bucket !== 1) throw new IncompleteQueryStoreResult();
    return { planId: bigintText(id), intervalId: bigintText(interval), startUtc: text(start), endUtc: text(end), recent: bucket === 1, executions: executions(count), avgDurationMs: metric(avg) };
  });
}

/** Permission errors can name the same catalog views as missing-object errors. */
export function isSqlServerQueryStoreUnavailableError(message: string | null | undefined): boolean {
  return /invalid object name\s+'sys\.(?:database_query_store_options|query_store_\w+)'/i.test(message ?? "");
}
