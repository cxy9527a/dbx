import type { QueryResult } from "@/types/database";
import type { SqlServerAgentScheduleInput } from "./sqlServerAgent";

export const AGENT_SCHEDULE_CATALOG_SQL = "EXEC msdb.dbo.sp_help_schedule @attached_schedules_only = 0;";

export interface AgentCatalogSchedule {
  id: number;
  uid: string;
  jobCount: number;
  definition: SqlServerAgentScheduleInput;
}

export interface AgentAffectedJob {
  id: string;
  name: string;
}

const guid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

function records(result: QueryResult, required: string[]) {
  if (result.execution_error) throw new Error(String(result.rows[0]?.[0] ?? "SQL Server Agent query failed."));
  if (result.truncated || result.has_more) throw new Error("SQL Server returned an incomplete schedule list.");
  const names = result.columns.map((name) => name.toLowerCase());
  if (!required.every((column) => names.includes(column))) throw new Error("SQL Server did not return the expected Agent metadata.");
  return result.rows.map((row) => Object.fromEntries(names.map((name, index) => [name, row[index]])) as Record<string, unknown>);
}

function integer(row: Record<string, unknown>, key: string): number {
  const value = row[key];
  if ((typeof value !== "number" && !(typeof value === "string" && /^\d+$/.test(value))) || !Number.isSafeInteger(Number(value))) {
    throw new Error(`SQL Server returned an invalid ${key}.`);
  }
  return Number(value);
}

function id(value: unknown): string {
  if (typeof value !== "string" || !guid.test(value)) throw new Error("SQL Server returned an invalid Agent identifier.");
  return value.toLowerCase();
}

export function agentScheduleCatalog(result: QueryResult): AgentCatalogSchedule[] {
  const catalog = records(result, ["schedule_id", "schedule_uid", "job_count", "freq_type"]).map((row) => {
    const scheduleId = integer(row, "schedule_id");
    const jobCount = integer(row, "job_count");
    const name = row.schedule_name ?? row.name;
    if (scheduleId < 1 || jobCount < 0 || typeof name !== "string" || !name) throw new Error("SQL Server returned incomplete schedule metadata.");
    const enabled = typeof row.enabled === "boolean" ? row.enabled : integer(row, "enabled") !== 0;
    return {
      id: scheduleId,
      uid: id(row.schedule_uid),
      jobCount,
      definition: {
        scheduleId,
        name,
        enabled,
        freqType: integer(row, "freq_type"),
        freqInterval: integer(row, "freq_interval"),
        freqSubdayType: integer(row, "freq_subday_type"),
        freqSubdayInterval: integer(row, "freq_subday_interval"),
        freqRelativeInterval: integer(row, "freq_relative_interval"),
        freqRecurrenceFactor: integer(row, "freq_recurrence_factor"),
        activeStartDate: integer(row, "active_start_date"),
        activeStartTime: integer(row, "active_start_time"),
        activeEndDate: integer(row, "active_end_date"),
        activeEndTime: integer(row, "active_end_time"),
      },
    };
  });
  if (new Set(catalog.map((item) => item.id)).size !== catalog.length || new Set(catalog.map((item) => item.uid)).size !== catalog.length) throw new Error("SQL Server returned duplicate schedule identifiers.");
  return catalog;
}

export function agentAffectedJobsSql(scheduleId: number): string {
  if (!Number.isSafeInteger(scheduleId) || scheduleId <= 0 || scheduleId > 2147483647) throw new Error("Invalid SQL Server Agent schedule identifier.");
  return `EXEC msdb.dbo.sp_help_jobs_in_schedule @schedule_id = ${scheduleId};`;
}

export function agentAffectedJobs(result: QueryResult, jobCount: number, jobId: string): AgentAffectedJob[] | null {
  const jobs = records(result, ["job_id", "name"]).map((row) => ({ id: id(row.job_id), name: typeof row.name === "string" ? row.name : "" }));
  if (jobs.length !== jobCount || new Set(jobs.map((job) => job.id)).size !== jobs.length || jobs.some((job) => !job.name) || !jobs.some((job) => job.id === jobId.toLowerCase())) return null;
  return jobs.sort((a, b) => a.name.localeCompare(b.name));
}
