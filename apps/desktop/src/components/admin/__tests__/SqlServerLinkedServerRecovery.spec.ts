// @vitest-environment happy-dom
import { createApp, nextTick, reactive, type App } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, expect, it, vi } from "vitest";
import { sqlServerLinkedServerEn as messages } from "@/i18n/locales/sqlServerLinkedServer";
import Dialog from "../SqlServerLinkedServerDialog.vue";
import { compareLinkedServer, linkedServerIntent, type SqlServerLinkedServerDetails } from "@/lib/sqlserver/sqlServerLinkedServer";

const mock = vi.hoisted(() => ({ write: vi.fn(), read: vi.fn(), tree: vi.fn() }));
vi.mock("@/lib/backend/api", () => ({ executeQuery: async () => ({ columns: ["full_visibility"], rows: [[1]] }), applySqlServerLinkedServer: mock.write, getSqlServerLinkedServerDetails: mock.read }));
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ getConfig: (id: string) => ({ read_only: id === "readonly" }), ensureConnected: vi.fn(), loadSqlServerLinkedServers: mock.tree }) }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
const catalog = { status: "available", name: "fixture", product: "SQL Server", options: { rpc: false, rpcOut: false }, logins: [], providers: [] };
const source = reactive<{ server: string | null; connectionId: string }>({ server: null, connectionId: "" });
let app: App;
let host: HTMLDivElement;
async function mount(server: string | null, connectionId = "mock") {
  host = document.createElement("div");
  document.body.append(host);
  Object.assign(source, { server, connectionId });
  app = createApp(Dialog, { source });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en: { sqlServerLinkedServer: messages } } }));
  app.mount(host);
  await vi.waitFor(() => expect(document.querySelector(server ? "dl" : "#dbx-linked-name")).not.toBeNull());
}
afterEach(() => {
  app.unmount();
  host.remove();
  vi.resetAllMocks();
});
const button = (label: string) => [...document.querySelectorAll("button")].find((el) => el.textContent?.trim() === label);
async function click(label: string) {
  const el = button(label);
  expect(el?.disabled).toBe(false);
  el!.click();
  await nextTick();
}
async function fill(selector: string, value: string) {
  const el = document.querySelector<HTMLInputElement>(selector)!;
  el.value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
}
const report = () => document.querySelector("section[aria-live]")?.textContent;

it("separates confirmed prefix from current options and never resends after tree refresh failure", async () => {
  mock.read.mockResolvedValueOnce(catalog).mockResolvedValue({ ...catalog, options: { rpc: false, rpcOut: true } });
  mock.write.mockResolvedValue({ status: "serverError", code: 123, message: "option failure", completedOperations: 1 });
  mock.tree.mockRejectedValue(new Error("tree failure"));
  await mount("fixture");
  await click("Server Options");
  for (const key of ["rpc", "rpcOut"]) document.querySelector<HTMLButtonElement>(`#dbx-linked-existing-${key}`)!.click();
  await nextTick();
  await click("Save options");
  await vi.waitFor(() => expect(report()).toContain("RPC Out: true — Matches"));
  expect(report()).toContain("RPC: true — Different");
  expect(report()).toContain("first 1");
  expect(document.body.textContent).toContain("123 · option failure");
  await click("Check catalog again");
  expect(mock.write).toHaveBeenCalledTimes(1);
  expect(button("Save options")).toBeUndefined();
});

it.each(["unknown", "rejection"])("locks a failed create (%s) and retries only the original read", async (mode) => {
  if (mode === "unknown") mock.write.mockResolvedValue({ status: "unknown", completedOperations: 1 });
  else mock.write.mockRejectedValue(new Error("lost response"));
  mock.read.mockRejectedValueOnce(new Error("read failed")).mockResolvedValue(catalog);
  await mount(null);
  await fill("#dbx-linked-name", "fixture");
  await click("Create");
  await vi.waitFor(() => expect(report()).toContain("does not prove deletion"));
  expect(report()).toContain("completed steps unknown");
  expect(button("Create")).toBeUndefined();
  expect(button("Drop")).toBeUndefined();
  await click("Check catalog again");
  await vi.waitFor(() => expect(report()).toContain("Linked server: fixture — Matches"));
  expect(report()).toContain("Unconfirmed");
  expect(report()).toContain("cannot be verified");
  expect(mock.read.mock.calls).toEqual([
    ["mock", "fixture"],
    ["mock", "fixture"],
  ]);
  expect(mock.write).toHaveBeenCalledTimes(1);
});

it("reloads the saved options even when refreshing the sidebar tree fails", async () => {
  mock.read.mockResolvedValueOnce(catalog).mockResolvedValue({ ...catalog, options: { ...catalog.options, rpcOut: true } });
  mock.write.mockResolvedValue({ status: "applied" });
  mock.tree.mockRejectedValue(new Error("tree refresh failed"));
  await mount("fixture");
  await click("Server Options");
  document.querySelector<HTMLButtonElement>("#dbx-linked-existing-rpcOut")!.click();
  await nextTick();
  await click("Save options");
  await vi.waitFor(() => expect(mock.tree).toHaveBeenCalledWith("mock", { force: true }));
  expect(mock.read).toHaveBeenCalledTimes(2);
  expect(button("Save options")?.disabled).toBe(true);
  expect(mock.write).toHaveBeenCalledTimes(1);
});

it("does not display a partial provider value echoed in a rejected transport response", async () => {
  mock.write.mockRejectedValue(new Error("upstream diagnostic: private-fragment"));
  mock.read.mockResolvedValue(catalog);
  await mount(null);
  await fill("#dbx-linked-name", "fixture");
  const select = document.querySelector<HTMLSelectElement>("#dbx-linked-type")!;
  select.value = "other";
  select.dispatchEvent(new Event("change", { bubbles: true }));
  await nextTick();
  await fill("#dbx-linked-provider", "MSOLEDBSQL");
  await fill("#dbx-linked-provstr", "Setting={first;private-fragment}");
  await click("Create");
  await vi.waitFor(() => expect(report()).toBeDefined());
  expect(document.body.textContent).not.toContain("private-fragment");
  expect(mock.write).toHaveBeenCalledTimes(1);
});

it("does not infer a removed mapping or verify the new remote password", async () => {
  mock.read.mockResolvedValueOnce({ ...catalog, logins: [{ localLogin: "old", usesSelfCredential: true }] }).mockResolvedValue({ ...catalog, logins: [{ localLogin: "local", remoteName: "remote", usesSelfCredential: false }] });
  mock.write.mockResolvedValue({ status: "serverError", code: 123, message: "failure", completedOperations: 1 });
  await mount("fixture");
  await click("Security");
  await click("Remove");
  await fill('[placeholder="Local login"]', "local");
  await fill('[placeholder="Remote login"]', "remote");
  await fill('[placeholder="Remote password"]', "fixture-only-marker");
  await click("Save logins");
  await vi.waitFor(() => expect(report()).toContain("local → remote — Matches"));
  expect(report()).toContain("old → Remove — Unconfirmed");
  expect(document.body.innerHTML).not.toContain("fixture-only-marker");
  expect(button("Drop")).toBeUndefined();
  expect(mock.write).toHaveBeenCalledTimes(1);
});

it("confirms only the visible absence of a remote account after a no-context write", async () => {
  mock.read.mockResolvedValueOnce(catalog).mockResolvedValue({ ...catalog, logins: [{ localLogin: null, usesSelfCredential: false, remoteName: null }] });
  mock.write.mockResolvedValue({ status: "unknown" });
  await mount("fixture");
  await click("Security");
  const mode = document.querySelector<HTMLSelectElement>("#dbx-linked-global-change")!;
  mode.value = "withoutSecurityContext";
  mode.dispatchEvent(new Event("change", { bubbles: true }));
  await nextTick();
  await click("Save logins");
  await vi.waitFor(() => expect(report()).toContain("No remote account (password unverified) — Matches"));
  expect(mock.write).toHaveBeenCalledTimes(1);
});

it.each([
  [true, "Matches"],
  [false, "Different"],
  [null, "Unconfirmed"],
] as const)("compares a promotion write with catalog value %s", async (actual, verdict) => {
  mock.read.mockResolvedValueOnce({ ...catalog, options: { remoteProcTransactionPromotion: false } }).mockResolvedValue({ ...catalog, options: { remoteProcTransactionPromotion: actual } });
  mock.write.mockResolvedValue({ status: "unknown" });
  await mount("fixture");
  await click("Server Options");
  document.querySelector<HTMLButtonElement>("#dbx-linked-existing-promotion")!.click();
  await nextTick();
  await click("Save options");
  await vi.waitFor(() => expect(report()).toContain(`Remote procedure transaction promotion: true — ${verdict}`));
  expect(button("Save options")).toBeUndefined();
  expect(mock.write).toHaveBeenCalledTimes(1);
});

it("compares formatted timeout values against numeric catalog values", () => {
  const intent = linkedServerIntent({
    kind: "saveOptions",
    name: "fixture",
    options: [
      { name: "connectTimeout", value: "+060" },
      { name: "queryTimeout", value: "002" },
    ],
  });
  const result: SqlServerLinkedServerDetails = {
    ...catalog,
    status: "available",
    reason: null,
    provider: null,
    dataSource: null,
    location: null,
    providerString: null,
    catalog: null,
    modifyDate: null,
    loginsReason: null,
    providersReason: null,
    options: { ...catalog.options, connectTimeout: 60, queryTimeout: 1, dataAccess: true, remoteLogin: false, collationCompatible: false, usesRemoteCollation: false, collationName: null },
  };
  expect(compareLinkedServer(intent, result).options).toEqual([true, false]);
});

it("compares a timeout using the integer value accepted by SQL Server", async () => {
  mock.read.mockResolvedValueOnce({ ...catalog, options: { connectTimeout: 0, queryTimeout: 0 } }).mockResolvedValue({ ...catalog, options: { connectTimeout: 60, queryTimeout: 0 } });
  mock.write.mockResolvedValue({ status: "serverError", code: 1, completedOperations: 1 });
  await mount("fixture");
  await click("Server Options");
  await fill("#dbx-linked-existing-connect", "060");
  await fill("#dbx-linked-existing-query", "120");
  await click("Save options");
  await vi.waitFor(() => expect(report()).toContain("60 — Matches"));
  expect(report()).toContain("120 — Different");
  expect(mock.write).toHaveBeenCalledTimes(1);
});

it("an invisible drop target is not confirmed deleted", async () => {
  mock.read.mockResolvedValueOnce(catalog).mockResolvedValue({ ...catalog, status: "denied" });
  mock.write.mockResolvedValue({ status: "serverError", code: 1, completedOperations: 0 });
  await mount("fixture");
  await click("Drop");
  await click("Click again to drop");
  await vi.waitFor(() => expect(report()).toContain("Drop: fixture — Unconfirmed"));
  expect(report()).toContain("first 0");
  expect(button("Drop")).toBeUndefined();
  expect(mock.write).toHaveBeenCalledTimes(1);
});

it("does not submit a create on a read-only connection", async () => {
  await mount(null, "readonly");
  await fill("#dbx-linked-name", "fixture");
  expect(button("Create")?.disabled).toBe(true);
  button("Create")!.click();
  expect(mock.write).not.toHaveBeenCalled();
});

it("discards an outstanding read when the connection changes", async () => {
  let finish!: (value: typeof catalog) => void;
  const read = new Promise<typeof catalog>((resolve) => {
    finish = resolve;
  });
  mock.write.mockResolvedValue({ status: "unknown" });
  mock.read.mockReturnValue(read);
  await mount(null);
  await fill("#dbx-linked-name", "fixture");
  await click("Create");
  await vi.waitFor(() => expect(mock.read).toHaveBeenCalledWith("mock", "fixture"));
  source.connectionId = "another";
  await nextTick();
  finish(catalog);
  await nextTick();
  await nextTick();
  expect(report()).toBeUndefined();
  expect(button("Create")).toBeUndefined();
  expect(button("Drop")).toBeUndefined();
  expect(mock.tree).not.toHaveBeenCalled();
  expect(mock.write).toHaveBeenCalledTimes(1);
});
