import { describe, expect, it } from "vitest";
import { agentJobIsIncomplete, agentRunOutcome, agentScheduleFrequency, agentScheduleWeekdays, formatAgentDate, formatAgentDateTime, formatAgentDuration, formatAgentServerDateTime, formatAgentTime, agentExecutionState } from "@/lib/sqlserver/sqlServerAgent";

describe("SQL Server Agent value formatting", () => {
  it("reads the packed YYYYMMDD and HHMMSS integers the Agent procedures return", () => {
    expect(formatAgentDateTime(20251210, 134500)).toBe("2025-12-10 13:45:00");
    expect(formatAgentDateTime(20251210, null)).toBe("2025-12-10 00:00:00");
    expect(formatAgentDateTime(0, 134500)).toBe("");
    expect(formatAgentDateTime(null, null)).toBe("");
    expect(formatAgentDateTime(2025121, 134500)).toBe("");
    expect(formatAgentTime(93000)).toBe("09:30:00");
    expect(formatAgentDate(20251210)).toBe("2025-12-10");
  });

  it("reads packed durations without inventing a value", () => {
    expect(formatAgentDuration(10203)).toBe("1h 02m 03s");
    expect(formatAgentDuration(1000203)).toBe("100h 02m 03s");
    expect(formatAgentDuration(10676)).toBe("");
    expect(formatAgentDuration(130)).toBe("1m 30s");
    expect(formatAgentDuration(5)).toBe("5s");
    expect(formatAgentDuration(0)).toBe("0s");
    expect(formatAgentDuration(null)).toBe("");
    expect(formatAgentDuration(-1)).toBe("");
  });

  it("keeps server datetimes in server time", () => {
    expect(formatAgentServerDateTime("2025-12-10T03:00:00.1234567")).toBe("2025-12-10 03:00:00");
    expect(formatAgentServerDateTime("2025-12-10 03:00:00.000")).toBe("2025-12-10 03:00:00");
    expect(formatAgentServerDateTime(null)).toBe("");
  });

  it("maps run status codes to the state the UI shows", () => {
    expect(agentRunOutcome(0)).toBe("failed");
    expect(agentRunOutcome(1)).toBe("succeeded");
    expect(agentRunOutcome(2)).toBe("retry");
    expect(agentRunOutcome(3)).toBe("cancelled");
    expect(agentRunOutcome(4)).toBe("running");
    expect(agentRunOutcome(null)).toBe("unknown");
  });

  it("treats a job as running only while the Agent reports an unfinished execution", () => {
    const base = { currentExecutionStatus: 0, startExecutionDate: null, stopExecutionDate: null };
    expect(agentExecutionState({ ...base, currentExecutionStatus: 1 }, "running")).toBe("running");
    expect(agentExecutionState({ ...base, startExecutionDate: "2025-12-10T03:00:00" }, "running")).toBe("running");
    expect(agentExecutionState({ ...base, startExecutionDate: "2025-12-10T03:00:00", stopExecutionDate: "2025-12-10T03:01:00" }, "running")).toBe("idle");
    expect(agentExecutionState(base, "running")).toBe("unknown");
    for (const [status, label] of [
      [2, "waitingForThread"],
      [3, "retrying"],
      [4, "idle"],
      [5, "suspended"],
      [7, "completing"],
    ] as const) {
      expect(agentExecutionState({ ...base, currentExecutionStatus: status }, "unknown")).toBe(label);
    }
    expect(agentExecutionState({ ...base, startExecutionDate: "2025-12-10T03:00:00" }, "unknown")).toBe("unknown");
    expect(agentExecutionState({ ...base, currentExecutionStatus: 1 }, "stopped")).toBe("unavailable");
  });

  it("describes schedule frequency codes and weekly day masks", () => {
    expect(agentScheduleFrequency(1)).toBe("once");
    expect(agentScheduleFrequency(4)).toBe("daily");
    expect(agentScheduleFrequency(8)).toBe("weekly");
    expect(agentScheduleFrequency(16)).toBe("monthly");
    expect(agentScheduleFrequency(32)).toBe("monthlyRelative");
    expect(agentScheduleFrequency(64)).toBe("agentStart");
    expect(agentScheduleFrequency(128)).toBe("cpuIdle");
    expect(agentScheduleFrequency(null)).toBe("unknown");
    expect(agentScheduleWeekdays(21)).toEqual([0, 2, 4]);
    expect(agentScheduleWeekdays(0)).toEqual([]);
  });

  it("flags jobs that cannot produce a run result yet", () => {
    expect(agentJobIsIncomplete({ hasStep: false, hasSchedule: true })).toBe(true);
    expect(agentJobIsIncomplete({ hasStep: true, hasSchedule: false })).toBe(true);
    expect(agentJobIsIncomplete({ hasStep: true, hasSchedule: true })).toBe(false);
  });
});
