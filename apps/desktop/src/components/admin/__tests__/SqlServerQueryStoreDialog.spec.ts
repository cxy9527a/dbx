// @vitest-environment happy-dom
import { createApp, h, nextTick, ref, type App } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import en from "@/i18n/locales/en";
import zhCN from "@/i18n/locales/zh-CN";
import zhTW from "@/i18n/locales/zh-TW";
import type { QueryResult } from "@/types/database";
import SqlServerQueryStoreDialog from "../SqlServerQueryStoreDialog.vue";

type Execute = typeof import("@/lib/backend/api").executeQuery;
const { execute } = vi.hoisted(() => ({ execute: vi.fn<Execute>() }));
vi.mock("@/lib/backend/api", () => ({ executeQuery: execute }));

const msg = en.sqlServerQueryStore;
const id = "9007199254740993";
const other = "9007199254740992";
const planA = "9007199254740997";
const planB = "9007199254740998";
const end = "2026-09-05T12:30:00.1234567";
const status = result("actual_state_desc readonly_reason current_storage_size_mb max_storage_size_mb query_capture_mode_desc interval_length_minutes as_of_utc", [["READ_WRITE", 0, 5, 100, "ALL", 60, end]]);
const cpu = result("query_id query_sql_text executions avg_cpu_ms avg_duration_ms max_duration_ms first_seen last_seen plan_count", [
  [id, "regressed", 6, 12.345, 6, 10, "first", "last", 2],
  [other, "improved", 5, 3, 6, 8, "first", "last", 1],
  ["3", "missing baseline", 1, 1, 6, 6, "first", "last", 1],
]);
const regressions = result("query_id query_sql_text recent_avg_ms prior_avg_ms recent_executions prior_executions increase_ms", [[id, "regressed", 6, 2, 6, 2, 4]]);
const plans = result("plan_id interval_id start_utc end_utc is_recent executions avg_duration_ms", [
  [planA, "2", "10:30", "11:30", 0, 2, 2],
  [planA, "3", "11:30", "12:00", 1, 2, 10],
  [planB, "4", "12:00", "13:00", 1, 4, 4],
]);

function result(headers: string, rows: QueryResult["rows"]): QueryResult {
  return { columns: headers.split(" "), rows, affected_rows: 0, execution_time_ms: 0 };
}

function fixture(sql: string): QueryResult {
  if (sql.includes("sys.database_query_store_options")) return status;
  if (sql.includes("ORDER BY avg_cpu_ms")) return cpu;
  if (sql.includes("ORDER BY increase_ms")) return regressions;
  if (sql.includes("ORDER BY i.start_time")) return sql.includes("rs.execution_type = 0") ? plans : { ...plans, rows: plans.rows.slice(1) };
  throw new Error(`Unexpected Query Store SQL: ${sql}`);
}

function pending() {
  let resolve!: (value: QueryResult) => void;
  let reject!: (cause: Error) => void;
  const promise = new Promise<QueryResult>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

let app: App | undefined;
let host: HTMLElement | undefined;
const settleRequests = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const db = ref("Reports");
const connection = ref("fixture");
const open = ref(true);
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
const button = (name: string) => [...dialog().querySelectorAll("button")].find((el) => el.textContent?.trim() === name)!;
const bodyRows = (table = 0) => [...dialog().querySelectorAll("table")[table].querySelectorAll("tbody tr")].map((row) => [...row.querySelectorAll("td")].map((cell) => cell.textContent?.trim()));
const waitText = (value: string) => vi.waitFor(() => expect(dialog()?.textContent).toContain(value));

function mount() {
  app = createApp({ setup: () => () => h(SqlServerQueryStoreDialog, { open: open.value, database: db.value, connectionId: connection.value }) });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en: { sqlServerQueryStore: msg, backendErrors: en.backendErrors, common: { close: "Close", refresh: "Refresh" } } } }));
  host = document.createElement("div");
  document.body.append(host);
  app.mount(host);
}

async function choosePeriod(label: string) {
  const trigger = dialog().querySelector<HTMLElement>('[role="combobox"]')!;
  trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(document.querySelectorAll('[role="option"]')).toHaveLength(3));
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => el.textContent?.trim() === label)!;
  option.focus();
  option.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await nextTick();
}

beforeEach(() => {
  db.value = "Reports";
  connection.value = "fixture";
  open.value = true;
  execute.mockReset().mockImplementation(async (_id, _db, sql) => fixture(sql));
});
afterEach(() => {
  app?.unmount();
  host?.remove();
  app = undefined;
  host = undefined;
});

it("shows the existing CPU columns and opens the selected bigint query's plan history from either report", async () => {
  mount();
  await waitText("missing baseline");
  expect(dialog().textContent).toContain("READ_WRITE · ALL · 5 / 100 MB");
  expect(bodyRows()[0]).toEqual([id, "regressed", "6", "12.35", "10", "2", "last"]);
  button(id).click();
  await waitText(planB);
  expect(bodyRows(1).map((row) => row[2])).toEqual([planA, planB]);
  button(msg.regressions).click();
  await waitText(msg.recentAvg);
  expect(bodyRows()).toEqual([[id, "regressed", "+4", "6", "2", "6", "2"]]);
  expect(dialog().textContent).not.toContain("missing baseline");
  expect(dialog().textContent).not.toContain("improved");
  expect(dialog().querySelector("h3")).toBeNull();
  button(id).click();
  await waitText(planB);
  expect(bodyRows(1)).toEqual([
    ["10:30", "11:30", "Prior", planA, "2", "2"],
    ["11:30", "12:00", "Recent", planA, "2", "10"],
    ["12:00", "13:00", "Recent", planB, "4", "4"],
  ]);
  for (const [conn, database, sql] of execute.mock.calls) {
    expect([conn, database]).toEqual([connection.value, db.value]);
    if (!sql.includes("sys.database_query_store_options")) expect(sql).toContain(end);
    expect(sql).not.toMatch(/\b(?:ALTER|EXEC|INSERT|UPDATE|DELETE|MERGE)\b/i);
  }
});

it("ignores an older plan response after selecting an adjacent bigint ID", async () => {
  mount();
  await waitText("improved");
  const old = pending();
  execute.mockImplementationOnce(() => old.promise);
  button(id).click();
  button(other).click();
  await waitText(planB);
  expect(dialog().querySelector("h3")?.textContent).toContain(other);
  expect(execute.mock.lastCall?.[2]).toContain(`CONVERT(bigint, '${other}')`);
  old.reject(new Error("stale denial"));
  await settleRequests();
  expect(dialog().textContent).not.toContain("stale denial");
  expect(dialog().textContent).toContain(planB);
});

it("invalidates active loads across period, database, connection and close changes", async () => {
  mount();
  await waitText("improved");
  const oldTimeline = pending();
  execute.mockImplementationOnce(() => oldTimeline.promise);
  button(id).click();
  await choosePeriod(msg.hours1);
  await vi.waitFor(() => expect(execute.mock.lastCall?.[2]).toContain("DATEADD(HOUR, -1,"));
  await waitText("improved");
  oldTimeline.resolve(plans);
  await settleRequests();
  expect(dialog().querySelector("h3")).toBeNull();
  const oldReport = pending();
  execute.mockImplementation(async (_id, database, sql) => (database === "Reports" && sql.includes("ORDER BY increase_ms") ? oldReport.promise : fixture(sql)));
  button(msg.regressions).click();
  await vi.waitFor(() => expect(execute.mock.lastCall?.[2]).toContain("ORDER BY increase_ms"));
  db.value = "OtherReports";
  await waitText(msg.recentAvg);
  oldReport.resolve({ ...regressions, rows: [] });
  await settleRequests();
  expect(bodyRows()[0][0]).toBe(id);
  const oldStatus = pending();
  execute.mockImplementationOnce(() => oldStatus.promise);
  connection.value = "another";
  await vi.waitFor(() => expect(execute.mock.lastCall?.slice(0, 2)).toEqual(["another", "OtherReports"]));
  open.value = false;
  await nextTick();
  open.value = true;
  await waitText(msg.recentAvg);
  oldStatus.reject(new Error("stale connection"));
  await settleRequests();
  expect(dialog().querySelector('[role="alert"]')).toBeNull();
  expect(bodyRows()[0][0]).toBe(id);
});

it("distinguishes denied, incomplete and valid empty reports, and keeps a failed timeline isolated", async () => {
  const denied = "VIEW DATABASE PERFORMANCE STATE permission denied on sys.query_store_plan";
  execute.mockImplementationOnce(async () => status).mockRejectedValueOnce(new Error(denied));
  mount();
  await waitText(denied);
  expect(dialog().querySelector('[role="alert"]')?.textContent).toContain(denied);
  expect(dialog().textContent).not.toContain(msg.empty);
  expect(dialog().textContent).not.toContain(msg.unavailable);
  execute.mockImplementationOnce(async () => status).mockResolvedValueOnce({ ...regressions, rows: [], has_more: true });
  button(msg.regressions).click();
  await waitText(msg.incomplete);
  expect(dialog().textContent).not.toContain(msg.noRegressions);
  execute.mockImplementationOnce(async () => status).mockResolvedValueOnce({ ...regressions, rows: [] });
  button("Refresh").click();
  await waitText(msg.noRegressions);
  expect(dialog().querySelector('[role="alert"]')).toBeNull();
  button(msg.cpu).click();
  await waitText("improved");
  execute.mockResolvedValueOnce({ ...plans, execution_error: true, rows: [[denied]] });
  button(id).click();
  await waitText(denied);
  expect(bodyRows()).toHaveLength(3);
  expect(dialog().textContent).not.toContain(msg.noIntervals);
  execute.mockResolvedValueOnce({ ...plans, rows: [] });
  button(id).click();
  await waitText(msg.noIntervals);
  expect(dialog().querySelector('[role="alert"]')).toBeNull();
});

it("supplies all Query Store labels and interpolation arguments in both Chinese locales", () => {
  for (const bundle of [zhCN.sqlServerQueryStore, zhTW.sqlServerQueryStore]) {
    const translated = bundle as Record<string, string>;
    expect(Object.keys(translated).sort()).toEqual(Object.keys(msg).sort());
    for (const key of Object.keys(msg) as (keyof typeof msg)[]) {
      if (key !== "storage") expect(translated[key]).toMatch(/\p{Script=Han}/u);
      expect(translated[key].match(/\{\w+\}/g) ?? []).toEqual(msg[key].match(/\{\w+\}/g) ?? []);
    }
  }
});
