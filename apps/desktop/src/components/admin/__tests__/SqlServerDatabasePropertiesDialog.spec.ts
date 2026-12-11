// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, ref, type App } from "vue";
import { createI18n } from "vue-i18n";
import { createPinia } from "pinia";
import { afterEach, expect, it, vi } from "vitest";
import type { QueryResult } from "@/types/database";
import SqlServerDatabasePropertiesDialog from "../SqlServerDatabasePropertiesDialog.vue";

const { executeQuery, executeMulti, cancelQuery, closeClientConnectionSession } = vi.hoisted(() => ({
  executeQuery: vi.fn(),
  executeMulti: vi.fn(),
  cancelQuery: vi.fn(),
  closeClientConnectionSession: vi.fn(),
}));
vi.mock("@/lib/backend/api", () => ({ executeQuery, executeMulti, cancelQuery, closeClientConnectionSession }));
const { getConfig } = vi.hoisted(() => ({ getConfig: vi.fn() }));
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ getConfig }) }));

let app: App;
let host: HTMLDivElement;
const connection = "fixture-connection";
const database = "Reporting";

const optionsRow = {
  name: database,
  state_desc: "ONLINE",
  recovery_model_desc: "FULL",
  compatibility_level: 150,
  collation_name: null,
  is_read_only: false,
  is_auto_close_on: false,
  is_auto_shrink_on: false,
  page_verify_option_desc: "CHECKSUM",
};
const dataFile = {
  file_id: 1,
  name: "report_data",
  type_desc: "ROWS",
  physical_name: "report.mdf",
  size: 8192,
  max_size: 32768,
  growth: 2048,
  is_percent_growth: false,
  is_read_only: false,
  database_name: database,
};
const logFile = {
  ...dataFile,
  file_id: 2,
  name: "report_log",
  type_desc: "LOG",
  physical_name: "report.ldf",
  size: 4096,
  max_size: 16384,
  growth: 10,
  is_percent_growth: true,
};

function catalog(records: Record<string, QueryResult["rows"][number][number]>[], columns = Object.keys(records[0] ?? {})): QueryResult {
  return { columns, rows: records.map((record) => columns.map((column) => record[column])), affected_rows: 0, execution_time_ms: 0 };
}

const optionsCatalog = catalog([optionsRow]);
const filesCatalog = catalog([dataFile, logFile]);

async function openDialog({ options = optionsCatalog, files = filesCatalog, readOnlyConnection = false } = {}) {
  const writes: string[] = [];
  getConfig.mockReturnValue({ id: connection, db_type: "sqlserver", read_only: readOnlyConnection });
  executeQuery.mockReset().mockImplementation(async (id, db, sql: string) => {
    const isAlter = /\bALTER\b/i.test(sql);
    if (isAlter) writes.push(sql);
    if (id !== connection || db !== database) throw new Error("Unexpected query target");
    if (isAlter) return catalog([]);
    if (/\bsys\.databases\b/i.test(sql)) return options;
    if (/\bsys\.master_files\b/i.test(sql)) return files;
    throw new Error(`Unexpected query: ${sql}`);
  });
  executeMulti.mockReset();
  cancelQuery.mockReset().mockResolvedValue(true);
  closeClientConnectionSession.mockReset().mockResolvedValue(true);
  const target = ref(database);
  const connectionId = ref(connection);
  const open = ref(true);
  app = createApp(
    defineComponent({
      setup: () => () =>
        h(SqlServerDatabasePropertiesDialog, {
          open: open.value,
          "onUpdate:open": (value: boolean) => {
            open.value = value;
          },
          connectionId: connectionId.value,
          database: target.value,
        }),
    }),
  );
  app.use(createPinia());
  app.use(createI18n({ legacy: false, locale: "en", missingWarn: false, fallbackWarn: false, messages: { en: {} } }));
  host = document.createElement("div");
  document.body.append(host);
  app.mount(host);
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
  await Promise.all(executeQuery.mock.results.map(({ value }) => value));
  await nextTick();
  const dialog = document.querySelector('[role="dialog"]')!;
  const row = (name: string) => dialog.querySelector(`[title="${name}"]`)!.parentElement!;
  const button = (label: string) => [...dialog.querySelectorAll("button")].find((el) => el.textContent?.trim() === label)!;
  return { dialog, row, button, save: button("common.save"), writes, target, connectionId, open };
}

afterEach(() => {
  app?.unmount();
  host?.remove();
});

async function edit(input: HTMLInputElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
  await nextTick();
}

it("shows catalog sizes and growth in their units without a pending write", async () => {
  const { row, save, writes } = await openDialog();
  for (const [name, size, max, growth, mode] of [
    ["report_data", "64", "256", "16", "MB"],
    ["report_log", "32", "128", "10", "%"],
  ]) {
    const file = row(name);
    expect([...file.children].slice(3, 5).map((cell) => cell.textContent?.trim())).toEqual([size, max]);
    expect(file.querySelector("input")!.value).toBe(growth);
    expect(file.querySelector('[role="combobox"]')!.textContent?.trim()).toBe(mode);
  }
  expect(save.disabled).toBe(true);
  expect(writes).toEqual([]);
});

const checkAction = "sqlServerIntegrity.action";
const confirmation = catalog([{ checked_database: database, check_error: 0 }]);

it("runs only the clicked check, leaves drafts editable, and preserves the ordinary save", async () => {
  const { dialog, row, button, save, writes } = await openDialog();
  expect(executeMulti).not.toHaveBeenCalled();
  const input = row("report_log").querySelector("input")!;
  await edit(input, "12");
  executeMulti.mockResolvedValue([confirmation]);
  button(checkAction).click();
  await vi.waitFor(() => expect(dialog.textContent).toContain("sqlServerIntegrity.clean"));
  const [[id, db, sql, , executionId, options]] = executeMulti.mock.calls;
  expect([id, db, sql]).toEqual([connection, database, "DBCC CHECKDB ([Reporting]) WITH NO_INFOMSGS, ALL_ERRORMSGS;\nSELECT DB_NAME() AS checked_database, @@ERROR AS check_error;"]);
  expect(options).toMatchObject({ clientSessionId: expect.stringContaining(executionId), timeoutSecs: 0 });
  expect(closeClientConnectionSession).toHaveBeenCalledWith(connection, database, options.clientSessionId);
  expect(writes).toEqual([]);
  expect(input.value).toBe("12");
  expect(save.disabled).toBe(false);
  save.click();
  await vi.waitFor(() => expect(writes).toEqual(["ALTER DATABASE [Reporting] MODIFY FILE (NAME = N'report_log', FILEGROWTH = 12%);"]));
  expect(executeMulti).toHaveBeenCalledTimes(1);
});

it("can check a read-only database and displays all server diagnostics as text", async () => {
  const { dialog, button, save, writes } = await openDialog({ options: catalog([{ ...optionsRow, is_read_only: true }]) });
  const diagnostic = "<em>Page (1:17)</em>";
  executeMulti.mockResolvedValue([catalog([{ Message: diagnostic }]), { ...confirmation, messages: [{ severity: "WARNING", message: "Consistency error", code: "8928", detail: "Object 12", hint: "See log" }] }]);
  button(checkAction).click();
  await vi.waitFor(() => expect(dialog.textContent).toContain("sqlServerIntegrity.review"));
  const output = dialog.querySelector("pre")!;
  expect(output.textContent).toContain(diagnostic);
  expect(output.querySelector("em")).toBeNull();
  expect(output.textContent).toContain("WARNING 8928 Consistency error Object 12 See log");
  expect(save.disabled).toBe(true);
  expect(writes).toEqual([]);
});

it("surfaces the ordinary backend restriction on a protected connection", async () => {
  const { dialog, button, save, writes } = await openDialog({ readOnlyConnection: true });
  const detail = "Operation blocked by connection protection";
  executeMulti.mockResolvedValue([{ ...confirmation, error: { version: 1, code: "DBX-TEST-1000", messageKey: "backendErrors.unknown", messageParams: {}, source: "backend", operationOutcome: "not_started", detail } }]);
  button(checkAction).click();
  await vi.waitFor(() => expect(dialog.textContent).toContain("sqlServerIntegrity.incomplete"));
  expect(dialog.querySelector("pre")!.textContent).toContain(detail);
  expect(save.disabled).toBe(true);
  expect(writes).toEqual([]);
});

it("shows a transport failure and allows retry alongside an invalid property draft", async () => {
  const { dialog, row, button, save, writes } = await openDialog();
  await edit(row("report_data").querySelector("input")!, "-1");
  executeMulti.mockRejectedValueOnce(new Error("Query canceled")).mockResolvedValueOnce([confirmation]);
  button(checkAction).click();
  await vi.waitFor(() => expect(dialog.textContent).toContain("sqlServerIntegrity.incomplete"));
  expect(dialog.querySelector("pre")!.textContent).toBeTruthy();
  button(checkAction).click();
  await vi.waitFor(() => expect(dialog.textContent).toContain("sqlServerIntegrity.clean"));
  expect(save.disabled).toBe(true);
  expect(writes).toEqual([]);
});

it("cancels only its own execution and ignores a subsequent clean reply", async () => {
  const { dialog, button } = await openDialog();
  let finish!: (results: QueryResult[]) => void;
  executeMulti.mockImplementationOnce(
    () =>
      new Promise<QueryResult[]>((resolve) => {
        finish = resolve;
      }),
  );
  button(checkAction).click();
  await nextTick();
  expect(button(checkAction).disabled).toBe(true);
  button(checkAction).click();
  expect(executeMulti).toHaveBeenCalledTimes(1);
  const [[, , , , executionId, options]] = executeMulti.mock.calls;
  cancelQuery.mockResolvedValue(false);
  button("common.cancel").click();
  await vi.waitFor(() => expect(dialog.textContent).toContain("sqlServerIntegrity.cancelUnconfirmed"));
  expect(cancelQuery.mock.calls).toEqual([[executionId]]);
  expect(closeClientConnectionSession).not.toHaveBeenCalled();
  finish([confirmation]);
  await vi.waitFor(() => expect(dialog.textContent).toContain("sqlServerIntegrity.stopped"));
  expect(dialog.textContent).not.toContain("sqlServerIntegrity.clean");
  expect(closeClientConnectionSession.mock.calls).toEqual([[connection, database, options.clientSessionId]]);
});

it.each(["database", "connection", "close"])("ignores a previous check after a %s change, even when its target is reopened", async (change) => {
  const { button, target, connectionId, open } = await openDialog();
  let finish!: (results: QueryResult[]) => void;
  executeMulti.mockImplementationOnce(
    () =>
      new Promise<QueryResult[]>((resolve) => {
        finish = resolve;
      }),
  );
  button(checkAction).click();
  const [[, , , , executionId, options]] = executeMulti.mock.calls;
  if (change === "database") target.value = "Other";
  if (change === "connection") connectionId.value = "other-connection";
  if (change === "close") button("common.close").click();
  await vi.waitFor(() => expect(cancelQuery.mock.calls).toEqual([[executionId]]));
  target.value = database;
  connectionId.value = connection;
  open.value = true;
  await vi.waitFor(() => expect(document.body.textContent).toContain(checkAction));
  finish([confirmation]);
  await vi.waitFor(() => expect(closeClientConnectionSession.mock.calls).toEqual([[connection, database, options.clientSessionId]]));
  expect(document.body.textContent).toContain("sqlServerIntegrity.idle");
  expect(document.body.textContent).not.toContain("sqlServerIntegrity.clean");
});

it("saves only the edited log file when its growth changes from 10% to 12%", async () => {
  const { row, save, writes } = await openDialog();
  await edit(row("report_log").querySelector("input")!, "12");
  expect(save.disabled).toBe(false);
  save.click();
  await vi.waitFor(() => expect(writes).toEqual(["ALTER DATABASE [Reporting] MODIFY FILE (NAME = N'report_log', FILEGROWTH = 12%);"]));
});

it("discards the pending change when the original growth is restored", async () => {
  const { row, save, writes } = await openDialog();
  const input = row("report_log").querySelector("input")!;
  await edit(input, "12");
  expect(save.disabled).toBe(false);
  await edit(input, "10");
  expect(save.disabled).toBe(true);
  expect(writes).toEqual([]);
});

it("blocks every write until an invalid growth draft is corrected", async () => {
  const { row, save, writes } = await openDialog();
  const data = row("report_data").querySelector("input")!;
  await edit(row("report_log").querySelector("input")!, "12");
  await edit(data, "0.001");
  expect(data.getAttribute("aria-invalid")).toBe("true");
  expect(save.disabled).toBe(true);
  save.click();
  expect(writes).toEqual([]);
  await edit(data, "16");
  expect(save.disabled).toBe(false);
  save.click();
  await vi.waitFor(() => expect(writes).toEqual(["ALTER DATABASE [Reporting] MODIFY FILE (NAME = N'report_log', FILEGROWTH = 12%);"]));
});

it("cannot apply the previous database's drafts after the new target fails to load", async () => {
  const { row, save, writes, target } = await openDialog();
  await edit(row("report_log").querySelector("input")!, "12");
  expect(save.disabled).toBe(false);
  target.value = "Unavailable";
  await vi.waitFor(() => expect(document.querySelector('[title="report_log"]')).toBeNull());
  expect(save.disabled).toBe(true);
  save.click();
  expect(executeQuery.mock.calls.filter(([, , sql]) => String(sql).startsWith("ALTER"))).toEqual([]);
  expect(writes).toEqual([]);
});

it("does not invent database options when the catalog omits them", async () => {
  const { row, save, writes } = await openDialog({ options: catalog([{ ...optionsRow, recovery_model_desc: null, page_verify_option_desc: null }]) });
  expect(save.disabled).toBe(true);
  await edit(row("report_log").querySelector("input")!, "12");
  save.click();
  await vi.waitFor(() => expect(writes).toEqual(["ALTER DATABASE [Reporting] MODIFY FILE (NAME = N'report_log', FILEGROWTH = 12%);"]));
});

it("disables growth editing and saving for a read-only database", async () => {
  const { row, save, writes } = await openDialog({ options: catalog([{ ...optionsRow, is_read_only: true }]) });
  expect(row("report_log").querySelector("input")!.disabled).toBe(true);
  expect(save.disabled).toBe(true);
  expect(writes).toEqual([]);
});

it.each(["rejected", "execution_error"] as const)("requires catalog readback before retrying a %s save", async (failure) => {
  const files = catalog([dataFile, logFile]);
  const { dialog, row, save } = await openDialog({ files });
  await edit(row("report_data").querySelector("input")!, "32");
  await edit(row("report_log").querySelector("input")!, "12");
  let finish!: () => void;
  executeQuery.mockImplementationOnce(
    () =>
      new Promise<QueryResult>((resolve, reject) => {
        finish = () => (failure === "rejected" ? reject(new Error("Write interrupted")) : resolve({ ...catalog([]), execution_error: true }));
      }),
  );
  const writes = () => executeQuery.mock.calls.map(([, , sql]) => String(sql)).filter((sql) => sql.startsWith("ALTER"));
  save.click();
  await nextTick();
  expect(row("report_log").querySelector("input")!.disabled).toBe(true);
  expect(writes()).toHaveLength(1);
  finish();
  await vi.waitFor(() => expect(dialog.querySelector('[role="alert"]')).not.toBeNull());
  expect(save.disabled).toBe(true);
  save.click();
  expect(writes()).toHaveLength(1);
  files.rows[0][files.columns.indexOf("growth")] = 4096;
  const reload = [...dialog.querySelectorAll("button")].find((button) => button.textContent?.trim() === "sqlServerFileGrowth.reload")!;
  reload.click();
  await vi.waitFor(() => {
    expect(dialog.querySelector('[role="alert"]')).toBeNull();
    expect(row("report_data").querySelector("input")!.value).toBe("32");
    expect(row("report_log").querySelector("input")!.value).toBe("10");
    expect(row("report_log").querySelector("input")!.disabled).toBe(false);
  });
  expect(save.disabled).toBe(true);
  await edit(row("report_log").querySelector("input")!, "12");
  save.click();
  await vi.waitFor(() => expect(writes().slice(1)).toEqual(["ALTER DATABASE [Reporting] MODIFY FILE (NAME = N'report_log', FILEGROWTH = 12%);"]));
});

it("blocks other edits while the compatibility level is invalid", async () => {
  const { dialog, row, save, writes } = await openDialog();
  await edit(row("report_log").querySelector("input")!, "12");
  const level = dialog.querySelector<HTMLInputElement>('input[type="number"]')!;
  await edit(level, "160.5");
  expect(level.getAttribute("aria-invalid")).toBe("true");
  expect(save.disabled).toBe(true);
  save.click();
  expect(writes).toEqual([]);
  await edit(level, "150");
  expect(save.disabled).toBe(false);
});

it.each([
  {
    reason: "both catalogs identify Foreign for a Reporting request",
    options: catalog([{ ...optionsRow, name: "Foreign" }]),
    files: catalog([dataFile, logFile].map((file) => ({ ...file, database_name: "Foreign" }))),
  },
  { reason: "only the log file belongs to Foreign", files: catalog([dataFile, { ...logFile, database_name: "Foreign" }]) },
  { reason: "the file catalog was truncated", files: { ...filesCatalog, truncated: true } },
  { reason: "the file catalog has more rows", files: { ...filesCatalog, has_more: true } },
  { reason: "the file query reports an execution error alongside valid rows", files: { ...filesCatalog, execution_error: true } },
  { reason: "the options query carries a structured error", options: { ...optionsCatalog, error: { version: 1, code: "DBX-TEST-1000", messageKey: "backendErrors.unknown", messageParams: {}, source: "backend", operationOutcome: "unknown" } } },
  { reason: "the file catalog has no rows", files: { ...filesCatalog, rows: [] } },
  {
    reason: "the database read-only column is missing",
    options: catalog(
      [optionsRow],
      optionsCatalog.columns.filter((col) => col !== "is_read_only"),
    ),
  },
  { reason: "the log file has no read-only value", files: catalog([dataFile, { ...logFile, is_read_only: null }]) },
] satisfies { reason: string; options?: QueryResult; files?: QueryResult }[])("blocks editing and ALTER when $reason", async ({ options, files }) => {
  const { dialog, save, writes } = await openDialog({ options, files });
  const reads = executeQuery.mock.calls.map(([id, db, sql]) => [id, db, sql]);
  expect(reads).toContainEqual([connection, database, expect.stringMatching(/\bsys\.databases\b/i)]);
  if (options === undefined) expect(reads).toContainEqual([connection, database, expect.stringMatching(/\bsys\.master_files\b/i)]);
  const controls = [...dialog.querySelectorAll('input[type="number"], input[inputmode="decimal"], [role="switch"], [role="combobox"]')];
  const editable = controls.filter((control) => !control.matches(':disabled, [readonly], [aria-disabled="true"]'));
  for (const control of editable) {
    if (control instanceof HTMLInputElement) await edit(control, control.type === "number" ? "160" : "12");
  }
  expect(dialog.textContent).not.toContain(checkAction);
  const saveDisabled = save.disabled;
  save.click();
  await nextTick();
  expect(writes).toEqual([]);
  expect(saveDisabled).toBe(true);
  expect(editable).toHaveLength(0);
});
