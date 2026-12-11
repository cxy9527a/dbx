export type SqlServerAgentStatus = "available" | "unsupported" | "denied" | "error";
export type SqlServerAgentServiceState = "running" | "stopped" | "unknown";
export type SqlServerAgentRunOutcome = "succeeded" | "failed" | "retry" | "cancelled" | "running" | "unknown";
export type SqlServerAgentFrequency = "once" | "daily" | "weekly" | "monthly" | "monthlyRelative" | "agentStart" | "cpuIdle" | "unknown";

export type SqlServerAgentNotifications = Record<
  "eventLog" | "email" | "netSend" | "pager",
  {
    level: number | null;
    operator: string | null;
  }
>;

export interface SqlServerAgentJob {
  notifications?: SqlServerAgentNotifications | null;
  jobId: string;
  name: string;
  enabled: boolean;
  description: string | null;
  owner: string | null;
  category: string | null;
  startStepId: number | null;
  dateCreated: string | null;
  dateModified: string | null;
  lastRunDate: number | null;
  lastRunTime: number | null;
  lastRunOutcome: number | null;
  nextRunDate: number | null;
  nextRunTime: number | null;
  currentExecutionStatus: number | null;
  currentExecutionStep: string | null;
  currentRetryAttempt: number | null;
  hasStep: boolean;
  hasSchedule: boolean;
  startExecutionDate: string | null;
  stopExecutionDate: string | null;
  nextScheduledRunDate: string | null;
  lastExecutedStepId: number | null;
  lastExecutedStepDate: string | null;
  lastRunRetries: number | null;
}

export type AgentCatalog = "alerts" | "operators" | "proxies" | "subsystems";
export interface AgentCatalogResult {
  status: "available" | "incomplete" | "denied" | "unsupported" | "error";
  rows: (string | null)[][];
}

export interface SqlServerAgentOverview {
  status: SqlServerAgentStatus;
  reason: string | null;
  canCreateJobs?: boolean | null;
  engineEdition: number | null;
  edition: string | null;
  productVersion: string | null;
  service: SqlServerAgentServiceState;
  jobs: SqlServerAgentJob[];
  jobsTruncated: boolean;
  activityReason: string | null;
  historyReason?: string | null;
  schedulesReason?: string | null;
}

export interface SqlServerAgentJobStep {
  stepId: number;
  stepName: string | null;
  subsystem: string | null;
  command: string | null;
  databaseName: string | null;
  server: string | null;
  onSuccessAction: number | null;
  onSuccessStepId: number | null;
  onFailAction: number | null;
  onFailStepId: number | null;
  retryAttempts: number | null;
  retryInterval: number | null;
  outputFileName: string | null;
  proxyId: number | null;
  proxyName: string | null;
  lastRunOutcome: number | null;
  lastRunDuration: number | null;
  lastRunRetries: number | null;
  lastRunDate: number | null;
  lastRunTime: number | null;
}

export interface SqlServerAgentJobSchedule {
  scheduleId: number | null;
  scheduleUid?: string | null;
  scheduleName: string | null;
  enabled: boolean;
  freqType: number | null;
  freqInterval: number | null;
  freqSubdayType: number | null;
  freqSubdayInterval: number | null;
  freqRelativeInterval: number | null;
  freqRecurrenceFactor: number | null;
  activeStartDate: number | null;
  activeStartTime: number | null;
  activeEndDate: number | null;
  activeEndTime: number | null;
  nextRunDate: number | null;
  nextRunTime: number | null;
  sharedJobCount: number;
}

export interface SqlServerAgentJobHistory {
  instanceId: number;
  stepId: number | null;
  stepName: string | null;
  runStatus: number | null;
  runDate: number | null;
  runTime: number | null;
  runDuration: number | null;
  retriesAttempted: number | null;
  message: string | null;
  sqlMessageId: number | null;
  sqlSeverity: number | null;
  server: string | null;
}

export interface SqlServerAgentJobPermissions {
  canEdit: boolean;
  canDelete: boolean;
  canStart: boolean;
  canStartAtStep: boolean;
  canStop: boolean;
  canSetEnabled: boolean;
}

export interface SqlServerAgentJobDetail {
  jobPermissions?: SqlServerAgentJobPermissions | null;
  status: SqlServerAgentStatus;
  reason: string | null;
  jobId: string;
  stepVersion: number | null;
  startStepId: number | null;
  steps: SqlServerAgentJobStep[];
  stepsReason: string | null;
  schedules: SqlServerAgentJobSchedule[];
  schedulesReason: string | null;
  activity: SqlServerAgentJob | null;
  activityReason: string | null;
  history: SqlServerAgentJobHistory[];
  historyTruncated: boolean;
  historyReason: string | null;
  metadataReason: string | null;
}

export type SqlServerAgentOutcome = { status: "applied" } | { status: "rejected"; reason: string } | { status: "serverError"; code: number; message: string | null } | { status: "unknown" };

export interface SqlServerAgentStepInput {
  name: string;
  subsystem: string;
  database: string | null;
  command: string;
  onSuccessAction: number;
  onSuccessStepId: number;
  onFailAction: number;
  onFailStepId: number;
  retryAttempts: number;
  retryInterval: number;
  proxyName: string | null;
  outputFileName: string | null;
}

export const AGENT_STEP_ACTIONS = { 1: "quitSuccess", 2: "quitFailure", 3: "next", 4: "jump" } as const;

export type SqlServerAgentStepDefinition = Pick<SqlServerAgentStepInput, "name" | "command" | "database" | "retryAttempts" | "retryInterval">;

export interface SqlServerAgentStepPlan {
  expectedVersion: number | null;
  startStepId: number;
  steps: (Pick<SqlServerAgentStepInput, "onSuccessAction" | "onSuccessStepId" | "onFailAction" | "onFailStepId"> & {
    sourceStepId: number | null;
    move: boolean;
    definition: SqlServerAgentStepDefinition | null;
  })[];
}

export interface SqlServerAgentScheduleInput {
  scheduleId: number | null;
  name: string;
  enabled: boolean;
  freqType: number;
  freqInterval: number;
  freqSubdayType: number;
  freqSubdayInterval: number;
  freqRelativeInterval: number;
  freqRecurrenceFactor: number;
  activeStartDate: number;
  activeStartTime: number;
  activeEndDate: number;
  activeEndTime: number;
}

export type SqlServerAgentScheduleChange =
  | { kind: "create"; schedule: SqlServerAgentScheduleInput }
  | { kind: "attach" | "detach"; scheduleId: number; scheduleUid: string }
  | { kind: "update"; scheduleUid: string; original: SqlServerAgentScheduleInput; schedule: SqlServerAgentScheduleInput; expectedJobIds: string[] };

export type SqlServerAgentRequest =
  | ({
      kind: "saveJob";
      replaceSteps: boolean;
      steps: SqlServerAgentStepInput[];
      stepPlan?: SqlServerAgentStepPlan;
      replaceSchedules: boolean;
      schedules: SqlServerAgentScheduleInput[];
      scheduleChanges?: SqlServerAgentScheduleChange[];
    } & (
      | { jobId: string | null; name: string; description: string | null; enabled: boolean; updateProperties?: boolean; propertyChanges?: never }
      | { jobId: string; propertyChanges: { name?: string; description?: string; enabled?: boolean }; name?: never; description?: never; enabled?: never; updateProperties?: never }
    ))
  | { kind: "deleteJob"; jobId: string }
  | { kind: "setEnabled"; jobId: string; enabled: boolean }
  | { kind: "startJob"; jobId: string; stepName: string | null }
  | { kind: "stopJob"; jobId: string };

function pad(value: number, width: number): string {
  return String(value).padStart(width, "0");
}

/** Agent dates and times are local server time packed as YYYYMMDD and HHMMSS integers. */
export function formatAgentDateTime(date: number | null | undefined, time: number | null | undefined): string {
  const day = formatAgentDate(date);
  if (!day) return "";
  return `${day} ${formatAgentTime(time) || "00:00:00"}`;
}

/** SQL Server drops leading zeros, so 09:30:00 is stored as 93000. */
export function formatAgentTime(time: number | null | undefined): string {
  if (!time || time <= 0) return "";
  const raw = String(time);
  if (!/^\d{1,6}$/.test(raw)) return "";
  const clock = pad(Number(raw), 6);
  return `${clock.slice(0, 2)}:${clock.slice(2, 4)}:${clock.slice(4, 6)}`;
}

export function formatAgentDate(date: number | null | undefined): string {
  if (!date || date <= 0) return "";
  const day = String(date);
  return /^\d{8}$/.test(day) ? `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}` : "";
}

/** SQL Server datetime values arrive as ISO strings; keep the readable part without a timezone shift. */
export function formatAgentServerDateTime(value: string | null | undefined): string {
  if (!value) return "";
  const match = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})/.exec(value.trim());
  return match ? `${match[1]} ${match[2]}` : value;
}

/** Durations are packed as HHMMSS integers. */
export function formatAgentDuration(duration: number | null | undefined): string {
  if (duration == null || !Number.isSafeInteger(duration) || duration < 0) return "";
  const hours = Math.floor(duration / 10000);
  const minutes = Math.floor(duration / 100) % 100;
  const seconds = duration % 100;
  if (minutes > 59 || seconds > 59) return "";
  if (hours > 0) return `${hours}h ${pad(minutes, 2)}m ${pad(seconds, 2)}s`;
  if (minutes > 0) return `${minutes}m ${pad(seconds, 2)}s`;
  return `${seconds}s`;
}

export function agentRunOutcome(status: number | null | undefined): SqlServerAgentRunOutcome {
  switch (status) {
    case 0:
      return "failed";
    case 1:
      return "succeeded";
    case 2:
      return "retry";
    case 3:
      return "cancelled";
    case 4:
      return "running";
    default:
      return "unknown";
  }
}

export function agentExecutionState(job: Pick<SqlServerAgentJob, "currentExecutionStatus" | "startExecutionDate" | "stopExecutionDate">, service: SqlServerAgentServiceState) {
  if (service === "stopped") return "unavailable";
  switch (job.currentExecutionStatus) {
    case 1:
      return "running";
    case 2:
      return "waitingForThread";
    case 3:
      return "retrying";
    case 4:
      return "idle";
    case 5:
      return "suspended";
    case 7:
      return "completing";
  }
  // An unfinished activity row can outlive the Agent service.
  if (service === "running" && job.startExecutionDate) return job.stopExecutionDate ? "idle" : "running";
  return "unknown";
}

export function agentScheduleFrequency(freqType: number | null | undefined): SqlServerAgentFrequency {
  switch (freqType) {
    case 1:
      return "once";
    case 4:
      return "daily";
    case 8:
      return "weekly";
    case 16:
      return "monthly";
    case 32:
      return "monthlyRelative";
    case 64:
      return "agentStart";
    case 128:
      return "cpuIdle";
    default:
      return "unknown";
  }
}

/** Weekly schedules pack the selected weekdays into a bit mask (1 = Sunday … 64 = Saturday). */
export function agentScheduleWeekdays(freqInterval: number | null | undefined): number[] {
  if (freqInterval == null || freqInterval <= 0) return [];
  return [1, 2, 4, 8, 16, 32, 64].map((bit, index) => (freqInterval & bit ? index : -1)).filter((day) => day >= 0);
}

/** A job without steps or schedules cannot produce a run result yet. */
export function agentJobIsIncomplete(job: Pick<SqlServerAgentJob, "hasStep" | "hasSchedule">): boolean {
  return !job.hasStep || !job.hasSchedule;
}

export type SqlServerAgentEditableFrequency = "once" | "daily" | "weekly" | "monthly" | "agentStart" | "cpuIdle" | "preserved";

/** Frequencies the editor can change; everything else is sent back untouched. */
export function agentEditableFrequency(freqType: number | null | undefined): SqlServerAgentEditableFrequency {
  switch (freqType) {
    case 1:
      return "once";
    case 4:
      return "daily";
    case 8:
      return "weekly";
    case 16:
      return "monthly";
    case 64:
      return "agentStart";
    case 128:
      return "cpuIdle";
    default:
      return "preserved";
  }
}

export function agentFrequencyCode(frequency: SqlServerAgentEditableFrequency): number {
  switch (frequency) {
    case "once":
      return 1;
    case "daily":
      return 4;
    case "weekly":
      return 8;
    case "monthly":
      return 16;
    case "agentStart":
      return 64;
    case "cpuIdle":
      return 128;
    default:
      return 0;
  }
}

export function agentDateToInput(date: number | null | undefined): string {
  return formatAgentDate(date);
}

export function agentInputToDate(value: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  return match ? Number(match[1]) * 10000 + Number(match[2]) * 100 + Number(match[3]) : 0;
}

export function agentTimeToInput(time: number | null | undefined): string {
  const formatted = formatAgentTime(time);
  return formatted ? formatted.slice(0, 5) : "";
}

/** Returns -1 when the input is not a valid HH:mm value. */
export function agentInputToTime(value: string): number {
  const match = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim());
  if (!match) return -1;
  return Number(match[1]) * 10000 + Number(match[2]) * 100 + Number(match[3] ?? "0");
}
