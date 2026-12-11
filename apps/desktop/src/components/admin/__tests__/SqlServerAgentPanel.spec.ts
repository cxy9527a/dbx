// @vitest-environment happy-dom
import { createApp, h, nextTick, reactive, type App } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sqlServerAgentEn as labels } from "@/i18n/locales/sqlServerAgent";
import type { ConnectionConfig } from "@/types/database";
import Panel from "../SqlServerAgentPanel.vue";

const api = vi.hoisted(() => ({ getSqlServerAgentCatalog: vi.fn(), getSqlServerAgentOverview: vi.fn(), getSqlServerAgentJob: vi.fn(), applySqlServerAgent: vi.fn(), executeQuery: vi.fn() }));
vi.mock("@/lib/backend/api", () => api);
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ ensureConnected: async () => {} }) }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
const reader = { canEdit: false, canDelete: false, canSetEnabled: false, canStart: false, canStartAtStep: false, canStop: false };
const operator = { ...reader, canSetEnabled: true, canStart: true, canStop: true };
const owner = { ...operator, canEdit: true, canDelete: true, canStartAtStep: true };
const jobs = ["Archive", "Report"].map((name, i) => ({ name, jobId: String(i), owner: "Other", enabled: true, currentExecutionStatus: i ? 4 : 1, currentExecutionStep: "Collect", startExecutionDate: "2026-12-01T01:00:00", nextScheduledRunDate: "2026-12-02T02:00:00" }));
const overview = { status: "available", service: "running", jobs };
function detail(jobId: string, jobPermissions?: typeof reader | null) {
  return { status: "available", jobId, jobPermissions, activity: jobs[Number(jobId)], steps: [{ stepId: 1, stepName: "Collect" }], schedules: [], history: [{ instanceId: 9, stepId: 1, stepName: "Collect", runStatus: 0, runDuration: 130, retriesAttempted: 2, message: `Failure for ${jobId}` }] };
}
let app: App;
let props: { connection: ConnectionConfig; tabId: string; view: "activity" | "jobs" };
async function mount(view: "activity" | "jobs" = "jobs", connection = {}) {
  props = reactive({ connection: { id: "A", name: "Synthetic", db_type: "sqlserver", ...connection } as ConnectionConfig, tabId: "tab", view });
  app = createApp({ render: () => h(Panel, props) });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en: { sqlServerAgent: labels } } }));
  app.mount(document.body.appendChild(document.createElement("div")));
  await settle();
}
async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await nextTick();
}
function button(label: string) {
  const b = [...document.querySelectorAll("button")].find((n) => n.textContent.trim() === label);
  if (!b) throw Error(label);
  return b;
}
it("shows the selected job's persisted notifications with reader permissions", async () => {
  const notifications = {
    eventLog: { level: 0, operator: null },
    email: { level: 1, operator: "Mail team" },
    netSend: { level: 2, operator: "Network team" },
    pager: { level: 3, operator: "Pager team" },
  };
  api.getSqlServerAgentOverview.mockResolvedValue({ ...overview, jobs: [{ ...jobs[0], notifications }, jobs[1]] });
  await mount();
  document.querySelector("summary")!.click();
  const rows = [...document.querySelectorAll("details dd")].map((row) => row.textContent.trim());
  expect(rows).toEqual(["Never", "On success · Operator: Mail team", "On failure · Operator: Network team", "On completion · Operator: Pager team"]);
  document.querySelectorAll<HTMLElement>("aside tbody tr")[1].click();
  await settle();
  expect(document.querySelector("details p")?.textContent).toBe("Unavailable");
  expect(document.querySelector("details dd")).toBeNull();
  expect(api.applySqlServerAgent).not.toHaveBeenCalled();
});

it("keeps unknown levels and partially visible operator metadata distinct", async () => {
  api.getSqlServerAgentOverview.mockResolvedValue({
    ...overview,
    jobs: [
      {
        ...jobs[0],
        notifications: {
          email: { level: null, operator: "Visible operator" },
          pager: { level: 9, operator: null },
        },
      },
    ],
  });
  await mount();
  expect(document.querySelector("details")?.textContent).toContain("Unavailable · Operator: Visible operator");
  expect(document.querySelector("details")?.textContent).toContain("Unsupported level (9)");
});

const actions = labels.actions;
async function history() {
  document.querySelectorAll<HTMLButtonElement>('[role="tab"]')[2].click();
  await nextTick();
}
beforeEach(() => {
  vi.resetAllMocks();
  api.getSqlServerAgentOverview.mockResolvedValue(overview);
  api.getSqlServerAgentJob.mockImplementation(async (_, id) => detail(id, reader));
  api.applySqlServerAgent.mockResolvedValue({ status: "applied" });
  api.executeQuery.mockResolvedValue({ columns: [], rows: [] });
});
afterEach(() => {
  app.unmount();
  document.body.replaceChildren();
});

it.each([reader, null, undefined])("preserves history while refusing reader or missing permissions", async (permissions) => {
  api.getSqlServerAgentJob.mockImplementation(async (_, id) => detail(id, permissions));
  await mount();
  for (const label of [actions.newJob, actions.edit, actions.delete, actions.start, actions.stop, actions.disable, actions.startFromStep]) {
    expect(button(label).disabled).toBe(true);
    button(label).dispatchEvent(new MouseEvent("click", { bubbles: true }));
  }
  await history();
  const failedRow = [...document.querySelectorAll<HTMLTableRowElement>("tr")].find((row) => row.textContent.includes("Failure for 0"))!;
  expect(failedRow.textContent).toContain("Collect");
  expect([...failedRow.cells].map((cell) => cell.textContent.trim()).slice(3)).toEqual(["1m 30s", "2", "Failure for 0"]);
  expect(api.applySqlServerAgent).not.toHaveBeenCalled();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});
it("uses the operator's individual grants even when service state is unknown", async () => {
  api.getSqlServerAgentOverview.mockResolvedValue({ ...overview, service: "unknown" });
  api.getSqlServerAgentJob.mockImplementation(async (_, id) => detail(id, operator));
  await mount();
  for (const label of [actions.edit, actions.delete, actions.startFromStep]) expect(button(label).disabled).toBe(true);
  for (const [label, kind] of [
    [actions.start, "startJob"],
    [actions.stop, "stopJob"],
    [actions.disable, "setEnabled"],
  ]) {
    button(label).click();
    await settle();
    expect(api.applySqlServerAgent).toHaveBeenLastCalledWith("A", expect.objectContaining({ jobId: "0", kind }));
  }
});
it("shows instance activity, filters rows and opens the selected history", async () => {
  await mount("activity");
  expect(api.getSqlServerAgentJob).not.toHaveBeenCalled();
  expect(document.querySelectorAll("aside tbody tr")).toHaveLength(2);
  expect(document.querySelector("aside")?.textContent).toContain("Collect");
  expect(document.querySelector("aside")?.textContent).toContain("2026-12-02 02:00:00");
  const filter = document.querySelector("input")!;
  filter.value = "report";
  filter.dispatchEvent(new Event("input"));
  await nextTick();
  expect(document.querySelectorAll("aside tbody tr")).toHaveLength(1);
  document.querySelector<HTMLElement>("aside tbody tr")!.click();
  await settle();
  expect(document.querySelector('[aria-selected="true"][role="tab"]')?.textContent).toContain(labels.tabs.activity);
  await history();
  expect(document.body.textContent).toContain("Failure for 1");
  button(labels.refresh).click();
  await settle();
  expect(api.getSqlServerAgentOverview).toHaveBeenCalledTimes(2);
});
it("offers the operator a confirmed step of a local job owned by another login", async () => {
  api.getSqlServerAgentJob.mockImplementation(async (_, id) => detail(id, { ...operator, canStartAtStep: true }));
  await mount();
  expect(button(actions.edit).disabled).toBe(true);
  button(actions.startFromStep).click();
  await settle();
  expect(api.applySqlServerAgent).toHaveBeenCalledExactlyOnceWith("A", { kind: "startJob", jobId: "0", stepName: "Collect" });
});

it("distinguishes suspended and queued work in the instance activity monitor", async () => {
  api.getSqlServerAgentOverview.mockResolvedValue({
    ...overview,
    jobs: [
      { ...jobs[0], currentExecutionStatus: 5 },
      { ...jobs[1], currentExecutionStatus: 2 },
    ],
  });
  await mount("activity");
  const rows = document.querySelectorAll("aside tbody tr");
  expect(rows[0].textContent).toContain(labels.activity.suspended);
  expect(rows[1].textContent).toContain(labels.activity.waitingForThread);
  expect(api.applySqlServerAgent).not.toHaveBeenCalled();
});

it("keeps stopped jobs editable with history and no live execution", async () => {
  api.getSqlServerAgentOverview.mockResolvedValue({ ...overview, service: "stopped", canCreateJobs: true });
  api.getSqlServerAgentJob.mockImplementation(async (_, id) => detail(id, owner));
  await mount();
  for (const label of [actions.start, actions.startFromStep, actions.stop]) expect(button(label).disabled).toBe(true);
  expect(button(actions.newJob).disabled).toBe(false);
  button(actions.edit).click();
  await settle();
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  const save = button(labels.editor.save);
  expect(save.disabled).toBe(false);
  props.tabId = "other";
  await settle();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  save.dispatchEvent(new MouseEvent("click"));
  expect(api.applySqlServerAgent).not.toHaveBeenCalled();
  await history();
  expect(document.body.textContent).toContain("Failure for 0");
  props.view = "activity";
  await settle();
  expect(document.querySelector("aside")?.textContent).toContain(labels.activity.unavailable);
  expect(document.querySelector("aside")?.textContent).not.toContain("Collect");
});
it.each([{ read_only: true }, { driver_profile: "sqlserver-legacy" }])("preserves transport restrictions", async (connection) => {
  api.getSqlServerAgentOverview.mockResolvedValue({ ...overview, canCreateJobs: true });
  api.getSqlServerAgentJob.mockImplementation(async (_, id) => detail(id, owner));
  await mount("jobs", connection);
  expect(() => button(actions.edit)).toThrow();
  expect(() => button(actions.newJob)).toThrow();
  await history();
  expect(document.body.textContent).toContain("Failure for 0");
});
it("discards delayed permissions for the same job ID on another instance", async () => {
  const pending = Promise.withResolvers<ReturnType<typeof detail>>();
  api.getSqlServerAgentJob.mockReturnValueOnce(pending.promise);
  await mount();
  props.connection.id = "B";
  await settle();
  pending.resolve(detail("0", owner));
  await settle();
  expect(button(actions.edit).disabled).toBe(true);
  expect(api.getSqlServerAgentJob).toHaveBeenLastCalledWith("B", "0");
});
it("saves an owner edit and starts the selected step with its own grant", async () => {
  api.getSqlServerAgentJob.mockImplementation(async (_, id) => detail(id, owner));
  await mount();
  button(actions.startFromStep).click();
  await settle();
  expect(api.applySqlServerAgent).toHaveBeenLastCalledWith("A", { kind: "startJob", jobId: "0", stepName: "Collect" });
  button(actions.edit).click();
  await settle();
  const name = document.querySelector<HTMLInputElement>("#dbx-agent-job-name")!;
  name.value = "Renamed archive";
  name.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
  button(labels.editor.save).click();
  await settle();
  const [connectionId, request] = api.applySqlServerAgent.mock.lastCall!;
  expect(connectionId).toBe("A");
  expect(request).toMatchObject({ kind: "saveJob", jobId: "0" });
  expect(request.propertyChanges).toEqual({ name: "Renamed archive" });
  expect(request).not.toHaveProperty("enabled");
});

it("requires two delete clicks and locks writes until readback finishes", async () => {
  api.getSqlServerAgentOverview.mockResolvedValue({ ...overview, canCreateJobs: true });
  api.getSqlServerAgentJob.mockImplementation(async (_, id) => detail(id, owner));
  await mount();
  button(actions.delete).click();
  await nextTick();
  expect(api.applySqlServerAgent).not.toHaveBeenCalled();
  const pending = Promise.withResolvers<typeof overview>();
  api.getSqlServerAgentOverview.mockReturnValueOnce(pending.promise);
  button(actions.confirmDelete).click();
  await settle();
  expect(api.applySqlServerAgent).toHaveBeenCalledExactlyOnceWith("A", { kind: "deleteJob", jobId: "0" });
  expect(button(actions.newJob).disabled).toBe(true);
  pending.resolve({ ...overview });
  await settle();
  expect(button(actions.edit).disabled).toBe(false);
});

it("opens instance catalogs on demand and discards a late response after switching", async () => {
  await mount("jobs", { read_only: true });
  button(labels.catalog.title).click();
  await settle();
  expect(api.getSqlServerAgentCatalog).not.toHaveBeenCalled();
  let finish!: (value: unknown) => void;
  api.getSqlServerAgentCatalog.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const select = document.querySelector("select")!;
  const choose = async (kind: string) => {
    select.value = kind;
    select.dispatchEvent(new Event("change"));
    await settle();
  };
  await choose("alerts");
  api.getSqlServerAgentCatalog.mockResolvedValue({ status: "available", rows: [["ETL", "1", "Daily imports", "1"]] });
  await choose("proxies");
  finish({ status: "denied", rows: [] });
  await settle();
  expect(api.getSqlServerAgentCatalog.mock.calls).toEqual([
    ["A", "alerts"],
    ["A", "proxies"],
  ]);
  expect(document.querySelector("tbody")?.textContent).toContain("Daily imports");
  expect(document.body.textContent).not.toContain(labels.catalog.denied);
  expect(api.applySqlServerAgent).not.toHaveBeenCalled();
});
