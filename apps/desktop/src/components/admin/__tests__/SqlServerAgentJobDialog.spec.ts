// @vitest-environment happy-dom

import { createApp, nextTick, type App } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sqlServerAgentEn } from "@/i18n/locales/sqlServerAgent";
import type { SqlServerAgentOutcome, SqlServerAgentScheduleChange } from "@/lib/sqlserver/sqlServerAgent";
import type { QueryResult } from "@/types/database";
import SqlServerAgentJobDialog from "../SqlServerAgentJobDialog.vue";

const mocks = vi.hoisted(() => ({ executeQuery: vi.fn(), apply: vi.fn(), canSave: vi.fn(), toast: vi.fn(), close: vi.fn(), saved: vi.fn(), refresh: vi.fn() }));
vi.mock("@/lib/backend/api", () => ({ executeQuery: mocks.executeQuery, applySqlServerAgent: mocks.apply }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: mocks.toast }) }));

const connectionId = "agent-test";
const job = { jobId: "10000000-0000-4000-8000-000000000001", name: "Archive orders", description: null, enabled: true, startStepId: 3 };
const backupDraft = { name: "Nightly warehouse backup", stepName: "Back up Warehouse", command: "BACKUP DATABASE [Warehouse] TO DISK = N'D:\\Backups\\Warehouse.bak';" };
const editor = sqlServerAgentEn.editor;
const selectOne = "SELECT 1;";
const stepMetadata = { stepVersion: 12, startStepId: 3 };
type StepMetadata = { stepVersion?: number | null; startStepId?: number | null };

function jobSteps() {
  const tsql = {
    subsystem: "TSQL",
    command: selectOne,
    databaseName: "Warehouse",
    retryAttempts: 2,
    retryInterval: 5,
    onSuccessAction: 1,
    onSuccessStepId: 0,
    onFailAction: 2,
    onFailStepId: 0,
  };
  return [
    { ...tsql, stepId: 1, stepName: "Refresh order totals", onSuccessAction: 4, onSuccessStepId: 3 },
    { ...tsql, stepId: 2, stepName: "Publish report package", subsystem: "SSIS", command: "(package placeholder)", databaseName: null, retryAttempts: 0, retryInterval: 0 },
    { ...tsql, stepId: 3, stepName: "Check order totals", onSuccessAction: 4, onSuccessStepId: 2, onFailAction: 4, onFailStepId: 1 },
  ];
}
const currentMember = { job_id: job.jobId, name: job.name };
const otherMember = { job_id: "10000000-0000-4000-8000-000000000002", name: "Publish totals" };
const members = [currentMember, otherMember];
const shared = {
  schedule_id: 17,
  schedule_uid: "20000000-0000-4000-8000-000000000017",
  schedule_name: "Warehouse hours",
  job_count: 2,
  enabled: 1,
  freq_type: 8,
  freq_interval: 10,
  freq_subday_type: 4,
  freq_subday_interval: 17,
  freq_relative_interval: 0,
  freq_recurrence_factor: 3,
  active_start_date: 20261102,
  active_start_time: 70439,
  active_end_date: 20280831,
  active_end_time: 194653,
};
const firstTwin = { ...shared, schedule_id: 23, schedule_uid: "20000000-0000-4000-8000-000000000023", schedule_name: "Nightly reports", job_count: 1 };
const secondTwin = { ...firstTwin, schedule_id: 29, schedule_uid: "20000000-0000-4000-8000-000000000029", job_count: 3, enabled: 0 };
const catalogRows = [shared, firstTwin, secondTwin];
const catalogSql = "EXEC msdb.dbo.sp_help_schedule @attached_schedules_only = 0;";
const membersSql = `EXEC msdb.dbo.sp_help_jobs_in_schedule @schedule_id = ${shared.schedule_id};`;

function resultSet(records: Record<string, string | number>[], columns = Object.keys(records[0] ?? {})): QueryResult {
  return { columns, rows: records.map((row) => columns.map((column) => row[column] ?? null)), affected_rows: 0, execution_time_ms: 1 };
}

let app: App | undefined;
let host: HTMLDivElement;

function renderEditor(linked = [shared], catalog: QueryResult | Promise<QueryResult> = resultSet(catalogRows), metadata: StepMetadata | null = stepMetadata, openedJob = job, draft?: typeof backupDraft) {
  mocks.executeQuery.mockImplementation(async (_id, _database, sql: string) => {
    if (sql === catalogSql) return catalog;
    if (sql === membersSql) return resultSet(members);
    throw new Error(`Unexpected Agent query: ${sql}`);
  });
  app = createApp(SqlServerAgentJobDialog, {
    connectionId,
    connectionName: "Warehouse",
    canSave: mocks.canSave,
    backupDraft: draft,
    onClose: mocks.close,
    job: metadata === null ? null : openedJob,
    detail: metadata && {
      status: "available",
      jobId: job.jobId,
      ...metadata,
      steps: jobSteps(),
      stepsReason: null,
      schedules: linked.map((row) => ({ scheduleId: row.schedule_id, scheduleName: row.schedule_name, sharedJobCount: row.job_count })),
    },
    onSaved: mocks.saved,
    onRefresh: mocks.refresh,
  });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en: { sqlServerAgent: sqlServerAgentEn } } }));
  host = document.createElement("div");
  document.body.append(host);
  app.mount(host);
}

function renderBackup(catalog?: QueryResult | Promise<QueryResult>) {
  renderEditor([], catalog, null, undefined, backupDraft);
}

async function mount(...args: Parameters<typeof renderEditor>) {
  renderEditor(...args);
  await waitForCatalog();
}

async function waitForCatalog() {
  await vi.waitFor(() => {
    expect(document.querySelector('[role="dialog"] #dbx-agent-job-name')).not.toBeNull();
    const statuses = [...document.querySelectorAll('[role="dialog"] [role="status"]')];
    expect(statuses.map((node) => node.textContent?.trim())).not.toContain(sqlServerAgentEn.loading);
  });
}

function findButton(root: ParentNode, label: string, schedule?: string) {
  return [...root.querySelectorAll("button")].find((node) => (node.textContent?.trim() === label || node.getAttribute("aria-label") === label) && (!schedule || node.parentElement?.textContent?.includes(schedule)));
}

function button(label: string, schedule?: string) {
  const found = findButton(document, label, schedule);
  if (!found) throw new Error(`Missing button ${label}${schedule ? ` for ${schedule}` : ""}`);
  return found;
}

function scheduleNameInput() {
  return document.querySelector<HTMLInputElement>('input[aria-label="Schedule name"]');
}

async function setValue(field: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, value: string) {
  field.value = value;
  field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  await nextTick();
}

function stepRows() {
  return [...document.querySelectorAll<HTMLElement>('[role="dialog"] [data-agent-step]')];
}

const nameSelector = 'input[aria-label="Step name"], input[placeholder="Step name"]';

function stepSelect(row: HTMLElement, label: string) {
  const field = row.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`);
  if (!field) throw new Error(`Missing step select ${label}`);
  return field;
}

function startSelect() {
  return document.querySelector<HTMLSelectElement>("#dbx-agent-start-step")!;
}

function isEditableControl(control: Element | null | undefined) {
  return !!control && !control.matches("[disabled], [readonly]") && !control.closest("fieldset[disabled]");
}

async function clickStepButton(row: HTMLElement, label: string) {
  const control = findButton(row, label);
  if (!control) throw new Error(`Missing step button ${label}`);
  expect(isEditableControl(control)).toBe(true);
  control.click();
  await nextTick();
}

async function fillTsql(row: HTMLElement, name: string) {
  await setValue(row.querySelector<HTMLInputElement>(nameSelector)!, name);
  await setValue(row.querySelector<HTMLTextAreaElement>('textarea[aria-label="Command"]')!, selectOne);
}

async function saveSteps(name = job.name) {
  button("Save").click();
  await vi.waitFor(() => expect(mocks.saved).toHaveBeenCalledExactlyOnceWith(name));
  expect(mocks.apply).toHaveBeenCalledTimes(1);
  const [id, request] = mocks.apply.mock.calls[0];
  expect(id).toBe(connectionId);
  expect(request).toMatchObject({ kind: "saveJob", replaceSteps: false, steps: [], scheduleChanges: [] });
  return request;
}

async function expectSaveBlocked(message: string) {
  button(editor.save).click();
  await nextTick();
  expect([...document.querySelectorAll('[role="alert"]')].map((node) => node.textContent?.trim())).toContain(message);
  expect(mocks.apply).not.toHaveBeenCalled();
}

function expectBothJobs(selector: string) {
  const text = document.querySelector(selector)?.textContent;
  expect(text).toContain(job.name);
  expect(text).toContain(otherMember.name);
}

function expectOnlyScheduleChange(change: SqlServerAgentScheduleChange) {
  expect(mocks.apply).toHaveBeenCalledExactlyOnceWith(
    connectionId,
    expect.objectContaining({
      kind: "saveJob",
      jobId: job.jobId,
      replaceSteps: false,
      steps: [],
      replaceSchedules: false,
      schedules: [],
    }),
  );
  const request = mocks.apply.mock.calls[0][1];
  expect(request.propertyChanges).toStrictEqual({});
  expect(request.stepPlan ?? null).toBeNull();
  expect(request.scheduleChanges).toStrictEqual([change]);
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.canSave.mockReturnValue(true);
  mocks.apply.mockResolvedValue({ status: "applied" });
});

afterEach(() => {
  app?.unmount();
  host?.remove();
});

it("saves only the edited description when another user disables the opened job", async () => {
  const openedJob = { ...job };
  await mount([shared], resultSet(catalogRows), stepMetadata, openedJob);
  openedJob.enabled = false;
  await setValue(document.querySelector<HTMLInputElement>("#dbx-agent-job-name")!, ` ${job.name} `);
  await setValue(document.querySelector<HTMLInputElement>("#dbx-agent-job-description")!, " revised description ");
  const request = await saveSteps();
  expect(request.propertyChanges).toStrictEqual({ description: "revised description" });
  for (const key of ["name", "enabled", "description", "updateProperties", "stepPlan"]) expect(request).not.toHaveProperty(key);
  expect(mocks.executeQuery).toHaveBeenCalledTimes(1);
});

it("submits only the enabled flag when toggled", async () => {
  await mount();
  document.querySelector<HTMLElement>("#dbx-agent-job-enabled")!.click();
  await nextTick();
  const request = await saveSteps();
  expect(request.propertyChanges).toStrictEqual({ enabled: false });
  expect(mocks.executeQuery).toHaveBeenCalledTimes(1);
});

it.each([
  { order: "declared", catalogColumns: Object.keys(shared), jobColumns: ["job_id", "name"] },
  { order: "reversed", catalogColumns: Object.keys(shared).reverse(), jobColumns: ["name", "job_id"] },
])("reviews both jobs before saving one shared update with $order result columns", async ({ catalogColumns, jobColumns }) => {
  await mount([shared], resultSet(catalogRows, catalogColumns));
  expect(mocks.executeQuery).toHaveBeenCalledTimes(1);
  const lookup = Promise.withResolvers<QueryResult>();
  mocks.executeQuery.mockReturnValueOnce(lookup.promise);
  button("Edit schedule").click();
  await nextTick();
  expect(button("Save").disabled).toBe(true);
  expect(button("Detach from job").disabled).toBe(true);
  expect(scheduleNameInput()).toBeNull();

  lookup.resolve(resultSet(members, jobColumns));
  await vi.waitFor(() => expect(scheduleNameInput()?.value).toBe(shared.schedule_name));
  expectBothJobs('[aria-label="Affected jobs"]');
  expect(document.querySelector<HTMLInputElement>('input[type="time"]')?.value).toBe("07:04:39");
  const editedName = "Warehouse reporting hours";
  await setValue(scheduleNameInput()!, editedName);
  button("Review affected jobs").click();
  await nextTick();
  expectBothJobs('[role="status"]');
  expect(button("Save shared changes").disabled).toBe(false);
  expect(mocks.apply).not.toHaveBeenCalled();

  button("Friday").click();
  await nextTick();
  expect(document.querySelector('[role="status"]')).toBeNull();
  button("Review affected jobs").click();
  await nextTick();
  expectBothJobs('[role="status"]');
  expect(document.querySelector('[role="status"]')?.textContent).toContain(editedName);
  expect(mocks.executeQuery.mock.calls.map((call) => call.slice(0, 3))).toEqual([
    [connectionId, "msdb", catalogSql],
    [connectionId, "msdb", membersSql],
  ]);
  expect(mocks.apply).not.toHaveBeenCalled();
  expect(mocks.saved).not.toHaveBeenCalled();

  button("Save shared changes").click();
  await vi.waitFor(() => expect(mocks.saved).toHaveBeenCalledExactlyOnceWith(job.name));
  const original = {
    scheduleId: 17,
    name: shared.schedule_name,
    enabled: true,
    freqType: 8,
    freqInterval: 10,
    freqSubdayType: 4,
    freqSubdayInterval: 17,
    freqRelativeInterval: 0,
    freqRecurrenceFactor: 3,
    activeStartDate: 20261102,
    activeStartTime: 70439,
    activeEndDate: 20280831,
    activeEndTime: 194653,
  };
  expectOnlyScheduleChange({ kind: "update", scheduleUid: shared.schedule_uid, original, schedule: { ...original, name: editedName, freqInterval: 42 }, expectedJobIds: [job.jobId, otherMember.job_id] });
  expect(mocks.toast).toHaveBeenCalledWith(sqlServerAgentEn.outcomes.saved, expect.any(Number));
});

it("converts a one-time schedule to daily with a valid execution time and preserves the end date", async () => {
  const once = { ...shared, job_count: 1, freq_type: 1, freq_interval: 0, freq_subday_type: 0, freq_subday_interval: 0, freq_recurrence_factor: 0 };
  await mount([once], resultSet([once]));
  mocks.executeQuery.mockResolvedValueOnce(resultSet([currentMember]));
  button("Edit schedule").click();
  await vi.waitFor(() => expect(scheduleNameInput()).not.toBeNull());
  await setValue(document.querySelector<HTMLSelectElement>('select[aria-label="Frequency"]')!, "daily");
  button("Save").click();
  await vi.waitFor(() => expect(mocks.saved).toHaveBeenCalled());
  const change = mocks.apply.mock.calls[0][1].scheduleChanges[0];
  expect(change.schedule).toMatchObject({ freqType: 4, freqInterval: 1, freqSubdayType: 1, freqSubdayInterval: 0, activeStartTime: 70439, activeEndDate: 20280831 });
});

it("attaches the selected ID when two available schedules have the same name", async () => {
  await mount();
  const picker = document.querySelector<HTMLSelectElement>("#dbx-agent-existing-schedule")!;
  expect([...picker.options].map((option) => option.textContent)).toEqual(expect.arrayContaining(["Nightly reports (#23)", "Nightly reports (#29)"]));
  expect(button("Attach to job").disabled).toBe(true);
  await setValue(picker, String(secondTwin.schedule_id));
  button("Attach to job").click();
  await nextTick();
  expect(button("Detach from job", secondTwin.schedule_name).disabled).toBe(false);
  expect([...picker.options].map((option) => option.value)).toContain(String(firstTwin.schedule_id));
  expect([...picker.options].map((option) => option.value)).not.toContain(String(secondTwin.schedule_id));
  expect(scheduleNameInput()).toBeNull();
  expect(mocks.apply).not.toHaveBeenCalled();

  button("Save").click();
  await vi.waitFor(() => expect(mocks.saved).toHaveBeenCalledWith(job.name));
  expectOnlyScheduleChange({ kind: "attach", scheduleId: secondTwin.schedule_id, scheduleUid: secondTwin.schedule_uid });
  expect(mocks.executeQuery).toHaveBeenCalledTimes(1);
});

it("detaches one shared schedule and keeps the inspected schedule without updating it", async () => {
  await mount([shared, secondTwin]);
  button("Edit schedule", shared.schedule_name).click();
  await vi.waitFor(() => expect(scheduleNameInput()?.value).toBe(shared.schedule_name));
  button("Detach from job", secondTwin.schedule_name).click();
  await nextTick();
  expect(scheduleNameInput()?.value).toBe(shared.schedule_name);
  expectBothJobs('[aria-label="Affected jobs"]');
  expect(document.querySelector("#dbx-agent-existing-schedule")?.textContent).toContain("Nightly reports (#29)");
  expect(mocks.apply).not.toHaveBeenCalled();

  button("Save").click();
  await vi.waitFor(() => expect(mocks.saved).toHaveBeenCalledWith(job.name));
  expectOnlyScheduleChange({ kind: "detach", scheduleId: secondTwin.schedule_id, scheduleUid: secondTwin.schedule_uid });
  expect(mocks.executeQuery).toHaveBeenCalledTimes(2);
});

const permissionMessage = "The EXECUTE permission was denied.";
const denied: QueryResult = { ...resultSet([{ message: permissionMessage }]), execution_error: true };
const incomplete = sqlServerAgentEn.editor.incompleteSchedules;

it.each([
  { reason: "permission is denied", result: denied, message: permissionMessage },
  { reason: "the result is truncated", result: { ...resultSet(members), truncated: true }, message: "incomplete" },
  { reason: "another page remains", result: { ...resultSet(members), has_more: true }, message: "incomplete" },
  { reason: "the count differs", result: resultSet([currentMember]), message: incomplete },
  { reason: "a job ID is repeated", result: resultSet([currentMember, { ...otherMember, job_id: job.jobId }]), message: incomplete },
  { reason: "the current job is missing at the expected count", result: resultSet([otherMember, { job_id: "10000000-0000-4000-8000-000000000003", name: "Refresh ledger" }]), message: incomplete },
])("blocks a shared edit when $reason and allows the membership read to be retried", async ({ result, message }) => {
  await mount();
  mocks.executeQuery.mockResolvedValueOnce(result);
  button("Edit schedule").click();
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain(message));
  expect(scheduleNameInput()).toBeNull();
  expect(document.querySelector('[aria-label="Affected jobs"]')).toBeNull();
  expect(button("Detach from job").disabled).toBe(false);
  expect(button("Edit schedule").disabled).toBe(false);
  expect(mocks.apply).not.toHaveBeenCalled();

  button("Edit schedule").click();
  await vi.waitFor(() => expect(scheduleNameInput()?.value).toBe(shared.schedule_name));
  expect(document.querySelector('[role="alert"]')).toBeNull();
  expectBothJobs('[aria-label="Affected jobs"]');
  expect(mocks.apply).not.toHaveBeenCalled();
});

it.each([
  { reason: "access is denied", result: denied, message: permissionMessage },
  { reason: "the catalog is truncated", result: { ...resultSet(catalogRows), truncated: true }, message: "incomplete" },
  { reason: "a linked schedule is missing", result: resultSet([firstTwin, secondTwin]), message: incomplete },
])("keeps existing attachments intact when $reason while allowing a new schedule", async ({ result, message }) => {
  await mount([shared], result);
  expect(document.querySelector('[role="alert"]')?.textContent).toContain(message);
  expect(document.querySelector("#dbx-agent-existing-schedule")).toBeNull();
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain(shared.schedule_name);
  expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain("Edit schedule");
  button("Add schedule").click();
  await nextTick();
  button("Save").click();
  await vi.waitFor(() => expect(mocks.saved).toHaveBeenCalledWith(job.name));
  expect(mocks.apply.mock.calls[0][1].scheduleChanges).toEqual([{ kind: "create", schedule: expect.objectContaining({ scheduleId: null }) }]);
});

it("preserves the edit and requires another review before retrying a rejected save", async () => {
  const write = Promise.withResolvers<SqlServerAgentOutcome>();
  mocks.apply.mockReturnValueOnce(write.promise);
  await mount();
  button("Edit schedule").click();
  await vi.waitFor(() => expect(scheduleNameInput()?.value).toBe(shared.schedule_name));
  await setValue(scheduleNameInput()!, "Revised hours");
  button("Review affected jobs").click();
  await nextTick();
  button("Save shared changes").click();
  await nextTick();
  expect(button("Saving…").disabled).toBe(true);
  expect(button("Cancel").disabled).toBe(true);

  const reason = "The schedule change was rejected.";
  write.resolve({ status: "rejected", reason });
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain(reason));
  expect(mocks.refresh).toHaveBeenCalledTimes(1);
  expect(mocks.saved).not.toHaveBeenCalled();
  expect(mocks.toast).not.toHaveBeenCalled();
  expect(scheduleNameInput()?.value).toBe("Revised hours");
  expectBothJobs('[aria-label="Affected jobs"]');
  expect(button("Cancel").disabled).toBe(false);
  expect(button("Review affected jobs").disabled).toBe(false);

  button("Review affected jobs").click();
  await nextTick();
  expectBothJobs('[role="status"]');
  expect(mocks.apply).toHaveBeenCalledTimes(1);
  button("Save shared changes").click();
  await vi.waitFor(() => expect(mocks.saved).toHaveBeenCalledExactlyOnceWith(job.name));
  expect(mocks.apply).toHaveBeenCalledTimes(2);
  expect(mocks.apply.mock.calls[1]).toEqual(mocks.apply.mock.calls[0]);
});

it("requires a fresh job after a membership change on the server", async () => {
  mocks.apply.mockResolvedValueOnce({ status: "serverError", code: 50000, message: "DBX_SCHEDULE_CHANGED: The jobs using this schedule changed." });
  await mount();
  button("Edit schedule").click();
  await vi.waitFor(() => expect(scheduleNameInput()).not.toBeNull());
  await setValue(scheduleNameInput()!, "Revised hours");
  button("Review affected jobs").click();
  await nextTick();
  button("Save shared changes").click();
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain(sqlServerAgentEn.editor.scheduleChanged));
  expect(button("Review affected jobs").disabled).toBe(true);
  expect(mocks.saved).not.toHaveBeenCalled();
});

it("keeps Cancel available and prevents a second write after an unknown save outcome", async () => {
  mocks.apply.mockResolvedValueOnce({ status: "unknown" });
  await mount();
  button("Detach from job").click();
  await nextTick();
  button("Save").click();
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain(sqlServerAgentEn.outcomes.unknown));
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain(sqlServerAgentEn.editor.reopen);
  expect(button("Cancel").disabled).toBe(false);
  expect(button("Save").disabled).toBe(true);
  button("Save").click();
  await nextTick();
  expectOnlyScheduleChange({ kind: "detach", scheduleId: shared.schedule_id, scheduleUid: shared.schedule_uid });
  expect(mocks.refresh).toHaveBeenCalledTimes(1);
  expect(mocks.saved).not.toHaveBeenCalled();
  expect(mocks.toast).not.toHaveBeenCalled();
});

it("keeps the start and both jump directions attached to their rows after insertion and a move", async () => {
  await mount();
  const [first, opaque, last] = stepRows();
  expect(startSelect().value).toBe("3");
  expect(stepSelect(first, editor.successTarget).value).toBe("3");
  expect(stepSelect(last, editor.failureTarget).value).toBe("1");
  expect(opaque.textContent).toContain("SSIS");
  expect([...opaque.querySelectorAll("input, textarea")].filter(isEditableControl)).toEqual([]);
  for (const label of [editor.moveUp, editor.moveDown, editor.removeStep]) {
    expect(isEditableControl(findButton(opaque, label))).toBe(false);
  }

  await clickStepButton(opaque, editor.insertBefore);
  const inserted = stepRows()[1];
  await fillTsql(inserted, "Read archive counts");
  await setValue(stepSelect(inserted, editor.onSuccess), "3");
  expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain(editor.moveWarning);
  await clickStepButton(stepRows()[0], editor.moveDown);
  await clickStepButton(stepRows()[1], editor.moveDown);
  const [, , moved, check] = stepRows();
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain(editor.moveWarning);
  await setValue(moved.querySelector<HTMLInputElement>(nameSelector)!, "Refresh archive totals");
  expect(startSelect().value).toBe("3");
  expect(stepSelect(moved, editor.successTarget).value).toBe("3");
  expect(stepSelect(check, editor.failureTarget).value).toBe("1");

  const request = await saveSteps();
  expect(request.jobId).toBe(job.jobId);
  expect(request.propertyChanges).toStrictEqual({});
  expect(request.stepPlan).toStrictEqual({
    expectedVersion: stepMetadata.stepVersion,
    startStepId: 4,
    steps: [
      {
        sourceStepId: null,
        move: false,
        definition: { name: "Read archive counts", command: selectOne, database: null, retryAttempts: 0, retryInterval: 0 },
        onSuccessAction: 3,
        onSuccessStepId: 0,
        onFailAction: 2,
        onFailStepId: 0,
      },
      { sourceStepId: 2, move: false, definition: null, onSuccessAction: 1, onSuccessStepId: 0, onFailAction: 2, onFailStepId: 0 },
      {
        sourceStepId: 1,
        move: true,
        definition: { name: "Refresh archive totals", command: selectOne, database: "Warehouse", retryAttempts: 2, retryInterval: 5 },
        onSuccessAction: 4,
        onSuccessStepId: 4,
        onFailAction: 2,
        onFailStepId: 0,
      },
      { sourceStepId: 3, move: false, definition: null, onSuccessAction: 4, onSuccessStepId: 2, onFailAction: 4, onFailStepId: 3 },
    ],
  });
});

it("does not rebuild a step whose move was undone before a different step moved", async () => {
  await mount();
  await clickStepButton(stepRows()[0], editor.moveDown);
  await clickStepButton(stepRows()[1], editor.moveUp);
  await clickStepButton(stepRows()[2], editor.moveUp);
  const request = await saveSteps();
  expect(request.stepPlan?.steps.map(({ sourceStepId, move }) => [sourceStepId, move])).toEqual([
    [1, false],
    [3, true],
    [2, false],
  ]);
});

it("requires a new start and failure target when another row takes the deleted target’s position", async () => {
  await mount([shared], undefined, { stepVersion: 0, startStepId: 1 });
  await clickStepButton(stepRows()[0], editor.removeStep);
  expect(stepRows()).toHaveLength(2);
  const failureTarget = stepSelect(stepRows()[1], editor.failureTarget);
  expect(["2", "3"]).not.toContain(startSelect().value);
  expect(["2", "3"]).not.toContain(failureTarget.value);
  button("Save").click();
  await nextTick();
  expect(mocks.apply).not.toHaveBeenCalled();

  await setValue(startSelect(), "3");
  button("Save").click();
  await nextTick();
  expect(mocks.apply).not.toHaveBeenCalled();
  await setValue(failureTarget, "2");
  const request = await saveSteps();
  expect(request.stepPlan).toStrictEqual({
    expectedVersion: 0,
    startStepId: 2,
    steps: [
      { sourceStepId: 2, move: false, definition: null, onSuccessAction: 1, onSuccessStepId: 0, onFailAction: 2, onFailStepId: 0 },
      { sourceStepId: 3, move: false, definition: null, onSuccessAction: 4, onSuccessStepId: 1, onFailAction: 4, onFailStepId: 1 },
    ],
  });
});

it.each([
  { reason: "an omitted version", metadata: { startStepId: 3 } },
  { reason: "a null version", metadata: { stepVersion: null, startStepId: 3 } },
  { reason: "a negative version", metadata: { stepVersion: -1, startStepId: 3 } },
  { reason: "a missing start step", metadata: { stepVersion: 12, startStepId: null } },
])("keeps steps read-only and saves schedule changes with $reason", async ({ metadata }) => {
  await mount([shared], undefined, metadata);
  expect(isEditableControl(findButton(document, editor.addStep))).toBe(false);
  expect(isEditableControl(startSelect())).toBe(false);
  for (const row of stepRows()) {
    expect([...row.querySelectorAll("input, textarea, select, button")].filter(isEditableControl)).toEqual([]);
  }
  button("Detach from job").click();
  await nextTick();
  button("Save").click();
  await vi.waitFor(() => expect(mocks.saved).toHaveBeenCalledWith(job.name));
  expectOnlyScheduleChange({ kind: "detach", scheduleId: shared.schedule_id, scheduleUid: shared.schedule_uid });
});

it("creates T-SQL steps with native actions, failure by default, and an explicit forward jump", async () => {
  await mount([], undefined, null);
  const name = "Verify warehouse counts";
  await setValue(document.querySelector<HTMLInputElement>("#dbx-agent-job-name")!, name);
  await fillTsql(stepRows()[0], "Read order counts");
  const firstKey = startSelect().value;
  expect(Number(firstKey)).toBeLessThan(0);
  button(editor.addStep).click();
  await nextTick();
  const [first, second] = stepRows();
  await fillTsql(second, "Check order counts");
  const draftKeys = [...startSelect().options].map((option) => option.value).filter((key) => Number(key) < 0);
  expect(draftKeys).toHaveLength(2);
  expect(draftKeys).toContain(firstKey);
  const secondKey = draftKeys.find((key) => key !== firstKey)!;
  expect(Number(secondKey)).toBeLessThan(0);
  for (const label of [editor.onSuccess, editor.onFail]) {
    const options = [...stepSelect(first, label).options];
    expect(Object.fromEntries(options.map((option) => [option.value, option.textContent?.trim()]))).toEqual({
      1: "Quit with success",
      2: "Quit with failure",
      3: "Go to next step",
      4: "Go to step",
    });
  }
  expect(stepSelect(first, editor.onFail).value).toBe("2");
  expect(stepSelect(second, editor.onFail).value).toBe("2");
  await setValue(stepSelect(first, editor.onSuccess), "4");
  await setValue(stepSelect(first, editor.successTarget), secondKey);

  const request = await saveSteps(name);
  expect(request.jobId).toBeNull();
  const defaults = { command: selectOne, database: null, retryAttempts: 0, retryInterval: 0 };
  expect(request.stepPlan).toStrictEqual({
    expectedVersion: null,
    startStepId: 1,
    steps: [
      { sourceStepId: null, move: false, definition: { name: "Read order counts", ...defaults }, onSuccessAction: 4, onSuccessStepId: 2, onFailAction: 2, onFailStepId: 0 },
      { sourceStepId: null, move: false, definition: { name: "Check order counts", ...defaults }, onSuccessAction: 1, onSuccessStepId: 0, onFailAction: 2, onFailStepId: 0 },
    ],
  });
});

it("prefills one editable backup step and keeps schedule edits made before the catalog arrives", async () => {
  const lookup = Promise.withResolvers<QueryResult>();
  renderBackup(lookup.promise);
  await vi.waitFor(() => expect(document.querySelector('[role="status"]')?.textContent).toBe(sqlServerAgentEn.loading));
  const name = document.querySelector<HTMLInputElement>("#dbx-agent-job-name")!;
  expect(name.value).toBe(backupDraft.name);
  expect(stepRows()).toHaveLength(1);
  const [step] = stepRows();
  const stepName = step.querySelector<HTMLInputElement>(nameSelector)!;
  const command = step.querySelector<HTMLTextAreaElement>("textarea")!;
  expect(stepName.value).toBe(backupDraft.stepName);
  expect(command.value).toBe(backupDraft.command);
  expect(step.querySelector<HTMLInputElement>('input[id$="-db"]')?.value).toBe("master");
  const frequency = document.querySelector<HTMLSelectElement>('select[aria-label="Frequency"]')!;
  const time = document.querySelector<HTMLInputElement>('input[type="time"]')!;
  expect(scheduleNameInput()?.value).toBe("Schedule 1");
  expect(document.querySelector<HTMLButtonElement>('section [role="switch"]')!.getAttribute("aria-checked")).toBe("true");
  expect(frequency.value).toBe("daily");
  expect(time.value).toBe("02:00");

  const jobName = "Weekly warehouse backup";
  const commandWithChecksum = backupDraft.command.replace(";", " WITH CHECKSUM;");
  await setValue(name, jobName);
  await setValue(stepName, "Back up with checksum");
  await setValue(command, commandWithChecksum);
  await setValue(scheduleNameInput()!, "Monday and Friday");
  await setValue(frequency, "weekly");
  await setValue(document.querySelector<HTMLInputElement>('section input[type="number"]')!, "2");
  button(sqlServerAgentEn.weekdays.fri).click();
  await setValue(document.querySelector<HTMLInputElement>('input[type="date"]')!, "2027-02-01");
  await setValue(time, "04:35:19");
  lookup.resolve(resultSet(catalogRows));
  await waitForCatalog();
  expect(document.querySelector("#dbx-agent-existing-schedule")).not.toBeNull();
  expect(scheduleNameInput()?.value).toBe("Monday and Friday");
  expect(mocks.apply).not.toHaveBeenCalled();

  button(editor.save).click();
  await vi.waitFor(() => expect(mocks.saved).toHaveBeenCalledExactlyOnceWith(jobName));
  expect(mocks.apply).toHaveBeenCalledExactlyOnceWith(connectionId, {
    kind: "saveJob",
    jobId: null,
    name: jobName,
    description: null,
    enabled: true,
    replaceSteps: false,
    steps: [],
    stepPlan: {
      expectedVersion: null,
      startStepId: 1,
      steps: [{ sourceStepId: null, move: false, definition: { name: "Back up with checksum", command: commandWithChecksum, database: "master", retryAttempts: 0, retryInterval: 0 }, onSuccessAction: 1, onSuccessStepId: 0, onFailAction: 2, onFailStepId: 0 }],
    },
    replaceSchedules: false,
    schedules: [],
    scheduleChanges: [{ kind: "create", schedule: expect.objectContaining({ scheduleId: null, enabled: true, name: "Monday and Friday", freqType: 8, freqInterval: 34, freqRecurrenceFactor: 2, activeStartDate: 20270201, activeStartTime: 43519 }) }],
  });
  expect(mocks.executeQuery.mock.calls.map((call) => call.slice(0, 3))).toEqual([[connectionId, "msdb", catalogSql]]);
});

it("requires an enabled backup schedule and honors the enabled flag on the selected catalog ID", async () => {
  const lookup = Promise.withResolvers<QueryResult>();
  renderBackup(lookup.promise);
  await vi.waitFor(() => expect(scheduleNameInput()).not.toBeNull());
  button(editor.removeSchedule).click();
  await nextTick();
  await expectSaveBlocked(editor.validation.backupSchedule);
  expect(button(editor.addSchedule).disabled).toBe(false);
  button(editor.addSchedule).click();
  await nextTick();
  document.querySelector<HTMLButtonElement>('section [role="switch"]')!.click();
  await nextTick();
  await expectSaveBlocked(editor.validation.backupSchedule);
  button(editor.removeSchedule).click();
  await nextTick();
  lookup.resolve(resultSet(catalogRows));
  await waitForCatalog();
  expect(scheduleNameInput()).toBeNull();

  const picker = document.querySelector<HTMLSelectElement>("#dbx-agent-existing-schedule")!;
  await setValue(picker, String(secondTwin.schedule_id));
  button(editor.attachSchedule).click();
  await nextTick();
  await expectSaveBlocked(editor.validation.backupSchedule);
  await setValue(picker, String(firstTwin.schedule_id));
  await expectSaveBlocked(editor.validation.backupSchedule);
  button(editor.attachSchedule).click();
  await nextTick();
  button(editor.save).click();
  await vi.waitFor(() => expect(mocks.saved).toHaveBeenCalledExactlyOnceWith(backupDraft.name));
  expect(mocks.apply).toHaveBeenCalledExactlyOnceWith(
    connectionId,
    expect.objectContaining({
      kind: "saveJob",
      jobId: null,
      scheduleChanges: [
        { kind: "attach", scheduleId: secondTwin.schedule_id, scheduleUid: secondTwin.schedule_uid },
        { kind: "attach", scheduleId: firstTwin.schedule_id, scheduleUid: firstTwin.schedule_uid },
      ],
    }),
  );
});

it.each(["pending", "denied"] as const)("saves the default daily backup while the catalog read is %s", async (state) => {
  const lookup = Promise.withResolvers<QueryResult>();
  renderBackup(state === "pending" ? lookup.promise : denied);
  await vi.waitFor(() => expect(document.querySelector(state === "pending" ? '[role="status"]' : '[role="alert"]')?.textContent).toBe(state === "pending" ? sqlServerAgentEn.loading : permissionMessage));
  button(editor.save).click();
  await vi.waitFor(() => expect(mocks.saved).toHaveBeenCalledExactlyOnceWith(backupDraft.name));
  if (state === "pending") {
    lookup.resolve(resultSet(catalogRows));
    await waitForCatalog();
  }
  expect(mocks.apply).toHaveBeenCalledExactlyOnceWith(
    connectionId,
    expect.objectContaining({
      kind: "saveJob",
      jobId: null,
      name: backupDraft.name,
      stepPlan: expect.objectContaining({ steps: [expect.objectContaining({ definition: expect.objectContaining({ name: backupDraft.stepName, command: backupDraft.command, database: "master" }) })] }),
      scheduleChanges: [{ kind: "create", schedule: expect.objectContaining({ scheduleId: null, enabled: true, freqType: 4, freqInterval: 1, activeStartTime: 20000 }) }],
    }),
  );
  expect(mocks.executeQuery.mock.calls.map((call) => call[2])).toEqual([catalogSql]);
});

it("checks the recurrence fields of a new backup schedule before sending a create request", async () => {
  renderBackup();
  await waitForCatalog();
  await setValue(document.querySelector<HTMLSelectElement>('select[aria-label="Frequency"]')!, "monthly");
  const [every, day] = document.querySelectorAll<HTMLInputElement>('section input[type="number"]');
  await setValue(every, "0");
  await expectSaveBlocked(editor.validation.scheduleInterval);
  await setValue(every, "1");
  await setValue(day, "32");
  await expectSaveBlocked(editor.validation.dayOfMonth);
  await setValue(day, "1");
  await setValue(document.querySelector<HTMLInputElement>('input[type="date"]')!, "1989-12-31");
  await expectSaveBlocked(editor.validation.date);
});

it("rechecks canSave on submit and lets the user cancel an edited backup without writing", async () => {
  renderBackup();
  await waitForCatalog();
  expect(button(editor.save).disabled).toBe(false);
  mocks.canSave.mockReturnValue(false);
  button(editor.save).click();
  await nextTick();
  expect(mocks.apply).not.toHaveBeenCalled();

  mocks.canSave.mockReturnValue(true);
  await setValue(scheduleNameInput()!, "Evening backup");
  button(editor.cancel).click();
  await nextTick();
  expect(mocks.close).toHaveBeenCalledTimes(1);
  expect(mocks.apply).not.toHaveBeenCalled();
  expect(mocks.saved).not.toHaveBeenCalled();
  expect(mocks.executeQuery.mock.calls.map((call) => call[2])).toEqual([catalogSql]);
});

it("ignores a backup draft when editing a job with no schedules", async () => {
  await mount([], undefined, stepMetadata, job, backupDraft);
  expect(document.querySelector<HTMLInputElement>("#dbx-agent-job-name")?.value).toBe(job.name);
  expect(stepRows().map((step) => step.querySelector<HTMLInputElement>(nameSelector)?.value)).toEqual(jobSteps().map((step) => step.stepName));
  expect(scheduleNameInput()).toBeNull();
  const request = await saveSteps();
  expect(request.jobId).toBe(job.jobId);
  expect(request.propertyChanges).toEqual({});
  expect(request).not.toHaveProperty("stepPlan");
});

it("reviews a shared schedule edit before saving it together with a step move", async () => {
  await mount();
  await clickStepButton(stepRows()[2], editor.moveUp);
  button("Edit schedule").click();
  await vi.waitFor(() => expect(scheduleNameInput()?.value).toBe(shared.schedule_name));
  await setValue(scheduleNameInput()!, "Revised reporting hours");
  button("Review affected jobs").click();
  await nextTick();
  expect(mocks.apply).not.toHaveBeenCalled();
  button("Save shared changes").click();
  await vi.waitFor(() => expect(mocks.saved).toHaveBeenCalledExactlyOnceWith(job.name));
  expect(mocks.apply).toHaveBeenCalledExactlyOnceWith(
    connectionId,
    expect.objectContaining({
      replaceSteps: false,
      steps: [],
      stepPlan: expect.objectContaining({
        expectedVersion: stepMetadata.stepVersion,
        startStepId: 2,
        steps: [expect.objectContaining({ sourceStepId: 1 }), expect.objectContaining({ sourceStepId: 3, move: true }), expect.objectContaining({ sourceStepId: 2, move: false, definition: null })],
      }),
      scheduleChanges: [expect.objectContaining({ kind: "update", scheduleUid: shared.schedule_uid, expectedJobIds: [job.jobId, otherMember.job_id] })],
    }),
  );
});
