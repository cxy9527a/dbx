// @vitest-environment happy-dom
import { createApp, h, nextTick, reactive, type App } from "vue";
import { createI18n } from "vue-i18n";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sqlServerDatabasePermissionsEn as en, sqlServerDatabasePermissionsZhCN as zhCN, sqlServerDatabasePermissionsZhTW as zhTW } from "@/i18n/locales/sqlServerDatabasePermissions";
import { shouldMarkDisconnected } from "@/lib/connection/connectionHealth";
import * as guard from "@/lib/database/productionExecutionGuard";
import type { DbExplicitPermission, DbPermissionSnapshot, DbPermissionTarget } from "@/lib/database/sqlServerDatabasePermissions";
import { useProductionSafetyStore } from "@/stores/productionSafetyStore";
import SqlServerDatabasePermissions from "../SqlServerDatabasePermissions.vue";

const api = vi.hoisted(() => ({ read: vi.fn(), prepare: vi.fn(), effective: vi.fn(), query: vi.fn(), access: vi.fn(), write: vi.fn() }));
vi.mock("@/lib/database/sqlServerDatabasePermissions", async (original) => ({
  ...(await original<typeof import("@/lib/database/sqlServerDatabasePermissions")>()),
  readDatabasePermissions: api.read,
  prepareDatabasePermission: api.prepare,
  readEffectiveDatabasePermissions: api.effective,
}));
vi.mock("@/lib/backend/api", () => ({ executeQuery: api.query }));
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => store }));

const first = { connectionId: "c1", database: "Books", kind: "user" as "user" | "role", principal: "reader" };
const config = (id: string) => ({ id, name: id, host: "host-1", db_type: "sqlserver", read_only: false, production_databases: [first.database] });
let configs: Map<string, ReturnType<typeof config>>;
let revision = 1;
const store = {
  getConfig: (id: string) => configs.get(id),
  connectedIds: reactive(new Set<string>()),
  isConnectionClosedByUser: vi.fn(),
  hasDisconnectInFlight: vi.fn(),
  connectionStateRevision: () => revision,
  recordConnectionLostError: vi.fn(),
};
const column: DbPermissionTarget = { scope: "column", schema: "Sales.EU", object: "invoice]2026", column: " net.cost] " };
const entry: DbExplicitPermission = { target: column, permission: "UPDATE", state: "W", grantor: "ledger_owner" };
// Preserve all whitespace, including the final newline, at both confirmation boundaries.
const reviewed = "-- checked identity\nREVOKE UPDATE ON OBJECT::[Sales.EU].[invoice]]2026] ([ net.cost]] ]) FROM [reader] AS [ledger_owner];\n";
function snapshot(connectionId = first.connectionId, database = first.database, kind = first.kind, principal = first.principal, entries = [entry]): DbPermissionSnapshot {
  return { connectionId, database, databaseId: 7, principal, principalId: 9, sid: "0x0a", kind, entries };
}
function access(database: string, value: string | null = "READ_WRITE", reader = 1) {
  return { columns: ["database_name", "updateability", "reader_id"], rows: [[database, value, reader]] };
}
function defer<T>() {
  let resolve!: (value: T) => void, reject!: (err: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
let app: App | undefined;
let host: HTMLDivElement;
let selection: typeof first;
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
async function mount(locale: "en" | "zh-CN" | "zh-TW" = "en") {
  const pinia = createPinia();
  setActivePinia(pinia);
  selection = reactive({ ...first });
  app = createApp({ setup: () => () => h(SqlServerDatabasePermissions, { ...selection }) });
  app.use(pinia);
  app.use(createI18n({ legacy: false, locale, messages: { en: { sqlServerDatabasePermissions: en }, "zh-CN": { sqlServerDatabasePermissions: zhCN }, "zh-TW": { sqlServerDatabasePermissions: zhTW } } }));
  host = document.createElement("div");
  document.body.append(host);
  app.mount(host);
  await flush();
}
function button(name: string) {
  return [...host.querySelectorAll("button")].find((item) => item.textContent?.trim() === name);
}
function blocked(name: string) {
  return button(name)?.disabled ?? true;
}
async function click(name: string) {
  const element = button(name);
  expect(element, `button ${name}`).toBeDefined();
  expect(element!.disabled, name).toBe(false);
  element!.click();
  await flush();
}
function field(name: string) {
  const label = [...host.querySelectorAll("label")].find((el) => el.textContent?.trim() === name);
  const element = label && host.querySelector<HTMLInputElement | HTMLSelectElement>(`[id="${label.htmlFor}"]`);
  if (!element) throw new Error(`Missing input: ${name}`);
  return element;
}
async function edit(name: string, value: string) {
  const el = field(name);
  el.value = value;
  el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  await nextTick();
}
async function previewColumn() {
  await click(en.useEntry);
  await click(en.preview);
  expect(host.querySelector("pre")?.textContent).toBe(reviewed);
}
async function requestApproval() {
  await previewColumn();
  await click(en.execute);
  const safety = useProductionSafetyStore();
  expect(safety.pending?.sql).toBe(reviewed);
  expect(safety.pending?.database).toBe(first.database);
  return safety;
}

beforeEach(() => {
  vi.resetAllMocks();
  configs = reactive(new Map(["c1", "c2"].map((id) => [id, config(id)])));
  store.connectedIds.clear();
  store.connectedIds.add("c1").add("c2");
  store.recordConnectionLostError.mockImplementation((id, message) => {
    if (!shouldMarkDisconnected(message)) return false;
    store.connectedIds.delete(id);
    return true;
  });
  revision = 1;
  api.read.mockImplementation(async (id, db, kind, name) => snapshot(id, db, kind, name));
  api.prepare.mockResolvedValue(reviewed);
  api.effective.mockResolvedValue(["VIEW DEFINITION"]);
  api.access.mockImplementation(async (_id, db) => access(db));
  api.write.mockResolvedValue({ columns: [], rows: [], affected_rows: 0 });
  api.query.mockImplementation((id, db, sql: string, ...args) => (sql.startsWith("SELECT DB_NAME()") ? api.access(id, db, sql) : api.write(id, db, sql, ...args)));
  vi.spyOn(guard, "executeWithProductionContextGuard");
});
afterEach(() => {
  app?.unmount();
  app = undefined;
  host?.remove();
  vi.restoreAllMocks();
});

it("renders explicit scope, qualified name, column, grantor and state, and preserves each original identifier and grantor", async () => {
  await mount();
  expect([...host.querySelectorAll("tbody td")].map((el) => el.textContent)).toEqual(["Column", "[Sales.EU].[invoice]]2026]", column.column, "UPDATE", "ledger_owner", "W · GRANT WITH GRANT OPTION", en.useEntry]);
  expect(api.effective).not.toHaveBeenCalled();
  await previewColumn();
  expect([field(en.schemaName).value, field(en.objectName).value, field(en.columnName).value]).toEqual([column.schema, column.object, column.column]);
  expect(api.prepare).toHaveBeenCalledExactlyOnceWith("c1", snapshot(), column, "UPDATE", "revoke", "ledger_owner");
  expect(api.write).not.toHaveBeenCalled();
  expect(guard.executeWithProductionContextGuard).not.toHaveBeenCalled();
  await click(en.checkEffective);
  expect(api.effective).toHaveBeenCalledExactlyOnceWith("c1", snapshot(), column);
  expect(host.querySelector("li")?.textContent).toBe("VIEW DEFINITION");
  await edit(en.columnName, "other.column");
  expect(host.querySelector("pre, li")).toBeNull();
  expect(blocked(en.execute)).toBe(true);
});

it.each([
  ["database", "CONNECT", "grant", {}],
  ["schema", "EXECUTE", "deny", { schema: "Data.EU" }],
  ["object", "SELECT", "grantOption", { schema: "Data.EU", object: "sales]net" }],
  ["column", "SELECT", "deny", { schema: "Data.EU", object: "sales]net", column: "amount.total" }],
] as const)("prepares a %s change from separate inputs without executing it", async (scope, permission, action, parts) => {
  await mount();
  await edit(en.scope, scope);
  for (const [key, value] of Object.entries(parts)) await edit(en[`${key}Name` as "schemaName" | "objectName" | "columnName"], value);
  await edit(en.permission, permission);
  await edit(en.action, action);
  await click(en.preview);
  expect(api.prepare).toHaveBeenCalledExactlyOnceWith("c1", snapshot(), { scope, ...parts }, permission, action, undefined);
  expect(api.write).not.toHaveBeenCalled();
});

it("requires the original grantor when several rows share a target and permission", async () => {
  const second = { ...entry, grantor: "other_owner" };
  api.read.mockResolvedValue(snapshot("c1", "Books", "user", "reader", [entry, second]));
  await mount();
  await edit(en.scope, "column");
  await edit(en.schemaName, column.schema!);
  await edit(en.objectName, column.object!);
  await edit(en.columnName, column.column!);
  await edit(en.permission, "UPDATE");
  await edit(en.action, "revoke");
  expect(field(en.grantor).value).toBe("");
  expect(blocked(en.preview)).toBe(true);
  host.querySelectorAll<HTMLButtonElement>("tbody button")[1].click();
  await nextTick();
  expect(field(en.grantor).value).toBe("other_owner");
  await click(en.preview);
  expect(api.prepare.mock.calls[0].slice(2)).toEqual([column, "UPDATE", "revoke", "other_owner"]);
  await edit(en.grantor, entry.grantor!);
  expect(host.querySelector("pre")).toBeNull();
  expect(blocked(en.execute)).toBe(true);
});

it("shows a hidden grantor explicitly and does not guess it", async () => {
  api.read.mockResolvedValue(snapshot("c1", "Books", "user", "reader", [{ ...entry, grantor: null }]));
  await mount();
  await click(en.useEntry);
  expect(host.textContent).toContain(en.unknownGrantor);
  expect(host.textContent).toContain(en.noGrantor);
  expect(blocked(en.preview)).toBe(true);
  expect(api.prepare).not.toHaveBeenCalled();
});

it("clears the old table, effective result, SQL and draft before reading the newly selected subject", async () => {
  await mount();
  await previewColumn();
  await click(en.checkEffective);
  const incoming = defer<DbPermissionSnapshot>();
  api.read.mockReturnValueOnce(incoming.promise);
  Object.assign(selection, { database: "Other", kind: "role", principal: "reader_role" });
  await nextTick();
  expect(api.read.mock.calls).toEqual([
    ["c1", "Books", "user", "reader"],
    ["c1", "Other", "role", "reader_role"],
  ]);
  expect(host.querySelector("tbody, pre, li, input")).toBeNull();
  expect(host.textContent).not.toContain(en.noExplicit);
  incoming.resolve(snapshot("c1", "Other", "role", "reader_role", []));
  await flush();
  expect(field(en.scope).value).toBe("database");
  expect(field(en.permission).value).toBe("");
  expect(field(en.action).value).toBe("grant");
  expect(host.textContent).toContain(en.roleHint);
  expect(button(en.checkEffective)).toBeUndefined();
  expect(blocked(en.execute)).toBe(true);
});

it("discards out-of-order reads across database, user, role and connection changes, including switching back to the same name", async () => {
  const waiting = Array.from({ length: 5 }, () => defer<DbPermissionSnapshot>());
  for (const request of waiting) api.read.mockReturnValueOnce(request.promise);
  await mount();
  selection.database = "Other";
  await nextTick();
  selection.principal = "new_user";
  await nextTick();
  selection.kind = "role";
  await nextTick();
  selection.connectionId = "c2";
  await nextTick();
  Object.assign(selection, first);
  await flush();
  expect(api.read).toHaveBeenCalledTimes(6);
  await previewColumn();
  waiting[4].reject(new Error("connection reset from stale request"));
  for (const request of waiting.slice(0, 4).reverse()) request.resolve(snapshot("c1", "Books", "user", "reader", [{ ...entry, grantor: "stale_grantor" }]));
  await flush();
  expect(store.recordConnectionLostError).not.toHaveBeenCalled();
  expect(host.textContent).not.toContain("stale_grantor");
  expect(api.access).toHaveBeenCalledTimes(1);
  expect(host.querySelector("pre")?.textContent).toBe(reviewed);
  expect(blocked(en.execute)).toBe(false);
});

it("ignores a late prepared SQL and effective result after the principal changes", async () => {
  await mount();
  const preparing = defer<string>(),
    checking = defer<string[]>();
  api.prepare.mockReturnValueOnce(preparing.promise);
  api.effective.mockReturnValueOnce(checking.promise);
  await click(en.useEntry);
  await click(en.preview);
  await click(en.checkEffective);
  selection.principal = "other_user";
  await flush();
  await edit(en.permission, "CONNECT");
  await click(en.preview);
  await click(en.checkEffective);
  preparing.resolve("stale preview");
  checking.resolve(["stale effective permission"]);
  await flush();
  expect(host.textContent).not.toContain("stale");
  expect(host.querySelector("pre")?.textContent).toBe(reviewed);
  expect(host.querySelector("li")?.textContent).toBe("VIEW DEFINITION");
});

it("keeps metadata errors distinct from empty explicit and effective permission lists", async () => {
  api.read.mockRejectedValueOnce(new Error("catalog access denied"));
  await mount();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("catalog access denied");
  expect(host.textContent).not.toContain(en.noExplicit);
  expect(blocked(en.preview)).toBe(true);
  api.read.mockResolvedValueOnce(snapshot("c1", "Books", "user", "reader", []));
  api.access.mockResolvedValueOnce(access("Books", "READ_WRITE", 18));
  await click(en.refresh);
  expect(host.textContent).toContain(en.limitedVisibility);
  expect(host.textContent).not.toContain(en.noExplicit);
  api.effective.mockRejectedValueOnce(new Error("impersonation denied"));
  await click(en.checkEffective);
  expect(host.textContent).toContain("impersonation denied");
  expect(host.textContent).not.toContain(en.noEffective);
  api.effective.mockResolvedValueOnce([]);
  await click(en.checkEffective);
  expect(host.textContent).toContain(en.noEffective);
});

it.each(["read-only connection", "read-only database", "unknown updateability", "wrong database", "failed probe"])("keeps %s viewable without allowing a change", async (mode) => {
  if (mode === "read-only connection") configs.get("c1")!.read_only = true;
  if (mode === "read-only database") api.access.mockResolvedValue(access("Books", "READ_ONLY"));
  if (mode === "unknown updateability") api.access.mockResolvedValue(access("Books", null));
  if (mode === "wrong database") api.access.mockResolvedValue(access("master"));
  if (mode === "failed probe") api.access.mockResolvedValue({ execution_error: true, rows: [["database metadata denied"]] });
  await mount();
  await click(en.useEntry);
  expect(host.textContent).toContain(mode === "read-only connection" ? en.readOnly : mode === "read-only database" ? en.databaseReadOnly : en.unknownAccess);
  expect(blocked(en.preview)).toBe(true);
  expect(blocked(en.execute)).toBe(true);
  await click(en.checkEffective);
  expect(api.effective).toHaveBeenCalledTimes(1);
  expect(api.prepare).not.toHaveBeenCalled();
  expect(api.write).not.toHaveBeenCalled();
});

it("uses the real database production guard and never dispatches a cancelled confirmation", async () => {
  await mount();
  const safety = await requestApproval();
  expect(guard.executeWithProductionContextGuard).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ connection: configs.get("c1"), database: "Books", scope: "database", reviewText: reviewed }));
  safety.cancel();
  await flush();
  expect(host.textContent).toContain(en.notSent);
  expect(api.write).not.toHaveBeenCalled();
  expect(api.read).toHaveBeenCalledTimes(1);
  expect(blocked(en.execute)).toBe(false);
});

it("sends exactly the reviewed SQL once and waits for a verified readback of the original principal", async () => {
  await mount();
  const safety = await requestApproval();
  const writing = defer<object>(),
    reread = defer<DbPermissionSnapshot>();
  api.write.mockReturnValueOnce(writing.promise);
  api.read.mockReturnValueOnce(reread.promise);
  button(en.execute)?.click();
  safety.confirm();
  await flush();
  expect(api.write).toHaveBeenCalledExactlyOnceWith("c1", "Books", reviewed, undefined, undefined, { executionMode: "simple" });
  expect(api.prepare).toHaveBeenCalledTimes(3);
  expect(api.prepare.mock.calls.every((args) => JSON.stringify(args) === JSON.stringify(api.prepare.mock.calls[0]))).toBe(true);
  expect(blocked(en.preview)).toBe(true);
  expect(blocked(en.execute)).toBe(true);
  writing.resolve({ columns: [], rows: [] });
  await flush();
  expect(api.read.mock.calls).toEqual([
    ["c1", "Books", "user", "reader"],
    ["c1", "Books", "user", "reader"],
  ]);
  expect(blocked(en.preview)).toBe(true);
  expect(host.textContent).not.toContain("Permissions reloaded");
  reread.resolve(snapshot("c1", "Books", "user", "reader", []));
  await flush();
  expect(host.textContent).toContain("Permissions reloaded for reader");
  expect(host.textContent).toContain(en.noExplicit);
  expect(blocked(en.execute)).toBe(true);
  expect(api.write).toHaveBeenCalledTimes(1);
});

it.each(["connection", "database", "principal", "kind", "fingerprint", "revision", "closed", "in-flight disconnect", "read-only", "database became read-only", "edited preview", "SQL changed", "unmounted"])("checks %s again after approval", async (change) => {
  await mount();
  const safety = await requestApproval();
  if (change === "connection") selection.connectionId = "c2";
  if (change === "database") selection.database = "archive";
  if (change === "principal") selection.principal = "other_user";
  if (change === "kind") selection.kind = "role";
  if (change === "fingerprint") configs.get("c1")!.host = "different-host";
  if (change === "revision") revision++;
  if (change === "closed") store.isConnectionClosedByUser.mockReturnValue(true);
  if (change === "in-flight disconnect") store.hasDisconnectInFlight.mockReturnValue(true);
  if (change === "read-only") configs.get("c1")!.read_only = true;
  if (change === "database became read-only") api.access.mockResolvedValue(access("Books", "READ_ONLY"));
  if (change === "edited preview") {
    await edit(en.action, "deny");
    await edit(en.action, "revoke");
  }
  if (change === "SQL changed") api.prepare.mockResolvedValueOnce(reviewed.trimEnd());
  if (change === "unmounted") {
    app!.unmount();
    app = undefined;
  }
  await nextTick();
  safety.confirm();
  await flush();
  expect(api.write).not.toHaveBeenCalled();
  expect(blocked(en.execute)).toBe(true);
});

it("rejects a changed SQL before even opening production confirmation", async () => {
  await mount();
  await previewColumn();
  api.prepare.mockResolvedValueOnce(reviewed.trimEnd());
  await click(en.execute);
  expect(guard.executeWithProductionContextGuard).not.toHaveBeenCalled();
  expect(api.write).not.toHaveBeenCalled();
  expect(blocked(en.preview)).toBe(true);
});

it.each(["error", "execution_error", "unknown response", "transport", "lost connection"])("consumes the preview on %s and permits another preview only after refreshing the original principal", async (mode) => {
  await mount();
  const safety = await requestApproval();
  if (mode === "error") api.write.mockResolvedValueOnce({ error: { detail: "permission denied" }, columns: [], rows: [] });
  if (mode === "execution_error") api.write.mockResolvedValueOnce({ execution_error: true, rows: [["permission denied"]], columns: ["error"] });
  if (mode === "unknown response") api.write.mockResolvedValueOnce({});
  if (mode === "transport") api.write.mockRejectedValueOnce(new Error("response interrupted"));
  if (mode === "lost connection") api.write.mockResolvedValueOnce({ error: { detail: "connection reset by peer" }, columns: [], rows: [] });
  safety.confirm();
  await flush();
  expect(api.write).toHaveBeenCalledTimes(1);
  expect(api.read).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain(mode === "error" || mode === "execution_error" ? "SQL Server reported an error: permission denied" : "Could not confirm whether the change took effect");
  expect(store.connectedIds.has("c1")).toBe(mode !== "lost connection");
  expect(blocked(en.preview)).toBe(true);
  expect(blocked(en.execute)).toBe(true);
  if (mode === "lost connection") {
    await click(en.refresh);
    expect(api.read).toHaveBeenCalledTimes(1);
    store.connectedIds.add("c1");
    revision++;
  }
  api.read.mockRejectedValueOnce(new Error("readback access denied"));
  await click(en.refresh);
  expect(blocked(en.preview)).toBe(true);
  expect(blocked(en.execute)).toBe(true);
  const reload = defer<DbPermissionSnapshot>();
  api.read.mockReturnValueOnce(reload.promise);
  await click(en.refresh);
  expect(api.read).toHaveBeenLastCalledWith("c1", "Books", "user", "reader");
  expect(blocked(en.preview)).toBe(true);
  reload.resolve(snapshot());
  await flush();
  await previewColumn();
  expect(api.write).toHaveBeenCalledTimes(1);
});

it("preserves the unknown-outcome warning when the session is lost with SQL in flight", async () => {
  await mount();
  const safety = await requestApproval(),
    writing = defer<object>();
  api.write.mockReturnValueOnce(writing.promise);
  safety.confirm();
  await flush();
  store.connectedIds.delete(first.connectionId);
  writing.resolve({ columns: [], rows: [] });
  await flush();
  expect(host.textContent).toContain("Could not confirm whether the change took effect");
  expect(blocked(en.preview)).toBe(true);
  expect(blocked(en.execute)).toBe(true);
  expect(api.write).toHaveBeenCalledTimes(1);
  expect(api.read).toHaveBeenCalledTimes(1);
});

it("discards a late successful readback after switching to another principal", async () => {
  await mount();
  const safety = await requestApproval(),
    reread = defer<DbPermissionSnapshot>();
  api.read.mockReturnValueOnce(reread.promise);
  safety.confirm();
  await flush();
  expect(api.read).toHaveBeenLastCalledWith("c1", "Books", "user", "reader");
  selection.kind = "role";
  await flush();
  reread.resolve(snapshot("c1", "Books", "user", "reader", [{ ...entry, grantor: "stale_grantor" }]));
  await flush();
  expect(host.textContent).toContain(en.roleHint);
  expect(host.textContent).not.toContain("stale_grantor");
  expect(host.textContent).not.toContain("Permissions reloaded");
  expect(api.read).toHaveBeenCalledTimes(3);
  expect(api.write).toHaveBeenCalledTimes(1);
});

it("does not accept a replacement principal with the same name as a readback", async () => {
  await mount();
  const safety = await requestApproval();
  api.read.mockResolvedValueOnce({ ...snapshot(), sid: "0x0b" });
  safety.confirm();
  await flush();
  expect(host.textContent).toContain(en.principalChanged);
  expect(host.textContent).toContain(en.readbackFailed);
  expect(blocked(en.preview)).toBe(true);
  expect(blocked(en.execute)).toBe(true);
  expect(api.write).toHaveBeenCalledTimes(1);
});

it("waits for the first write to settle when switching away and back to the same principal", async () => {
  await mount();
  const safety = await requestApproval(),
    writing = defer<object>();
  api.write.mockReturnValueOnce(writing.promise);
  safety.confirm();
  await flush();
  selection.principal = "other";
  await flush();
  selection.principal = "reader";
  await flush();
  expect(api.read.mock.calls).toEqual([
    ["c1", "Books", "user", "reader"],
    ["c1", "Books", "user", "other"],
  ]);
  expect(blocked(en.preview)).toBe(true);
  writing.resolve({ columns: [], rows: [] });
  await flush();
  expect(api.read.mock.calls[2]).toEqual(["c1", "Books", "user", "reader"]);
  expect(host.querySelector("tbody")).not.toBeNull();
  expect(host.querySelector("pre")).toBeNull();
  expect(api.write).toHaveBeenCalledTimes(1);
});

it.each(["zh-CN", "zh-TW"] as const)("renders the registered %s panel messages", async (locale) => {
  await mount(locale);
  selection.kind = "role";
  await flush();
  const messages = locale === "zh-CN" ? zhCN : zhTW;
  expect(host.textContent).toContain(messages.title);
  expect(host.textContent).toContain(messages.roleHint);
  expect(button(messages.preview)).toBeDefined();
  expect(host.textContent).not.toContain("sqlServerDatabasePermissions.");
});
