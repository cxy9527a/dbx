// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, ref, type App } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { buildSqlServerDatabaseTreeNodes } from "@/lib/database/sqlServerTree";
import { useSettingsStore } from "@/stores/settingsStore";
import type { TreeNode } from "@/types/database";

const executeQuery = vi.hoisted(() => vi.fn());

vi.mock("@/lib/backend/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/backend/api")>();
  return { ...actual, listPlugins: vi.fn().mockResolvedValue([]), executeQuery };
});

import SidebarTreeRuntimeHost from "@/components/sidebar/SidebarTreeRuntimeHost.vue";
import { useConnectionStore } from "@/stores/connectionStore";

const mountedApps: App<Element>[] = [];
const tr = (key: string, params?: Record<string, unknown>) => i18n.global.t(key, params || {});

async function mountHost(groupNode: TreeNode) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useConnectionStore();
  const host = ref<InstanceType<typeof SidebarTreeRuntimeHost> | null>(null);
  const root = defineComponent({ setup: () => () => h(SidebarTreeRuntimeHost, { ref: host, node: groupNode, depth: 0 }) });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const app = createApp(root);
  app.use(pinia);
  app.use(i18n);
  app.mount(container);
  mountedApps.push(app);
  await nextTick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await nextTick();
  return { host: host.value!, store };
}

afterEach(() => {
  for (const app of mountedApps.splice(0)) app.unmount();
  document.body.innerHTML = "";
});

describe("Connection group context menu in SidebarTreeRuntimeHost", () => {
  it("includes open and close connection actions with appropriate counts and enabled states", async () => {
    const groupNode: TreeNode = {
      id: "group-1",
      label: "My Group",
      type: "connection-group",
      isExpanded: true,
      children: [],
    };
    const { host, store } = await mountHost(groupNode);

    // Mock connections in group
    vi.spyOn(store, "connectionIdsInGroups").mockReturnValue(["conn-1", "conn-2"]);
    store.connectedIds = new Set(["conn-1"]);

    const menu = host.buildContextMenu(groupNode);
    const openItem = menu.find((item) => item.sidebarActionId === "connectionGroup.openConnections");
    const closeItem = menu.find((item) => item.sidebarActionId === "connectionGroup.closeConnections");

    expect(openItem).toBeDefined();
    expect(openItem?.label).toBe(tr("connectionGroup.openConnections", { count: 1 }));
    expect(openItem?.disabled).toBe(false);

    expect(closeItem).toBeDefined();
    expect(closeItem?.label).toBe(tr("connectionGroup.closeConnections", { count: 1 }));
    expect(closeItem?.disabled).toBe(false);
  });

  it("disables openConnections when all connections in group are already connected", async () => {
    const groupNode: TreeNode = {
      id: "group-1",
      label: "My Group",
      type: "connection-group",
      isExpanded: true,
      children: [],
    };
    const { host, store } = await mountHost(groupNode);

    vi.spyOn(store, "connectionIdsInGroups").mockReturnValue(["conn-1", "conn-2"]);
    store.connectedIds = new Set(["conn-1", "conn-2"]);

    const menu = host.buildContextMenu(groupNode);
    const openItem = menu.find((item) => item.sidebarActionId === "connectionGroup.openConnections");
    const closeItem = menu.find((item) => item.sidebarActionId === "connectionGroup.closeConnections");

    expect(openItem?.disabled).toBe(true);
    expect(openItem?.label).toBe(tr("connectionGroup.openConnections", { count: 0 }));

    expect(closeItem?.disabled).toBe(false);
    expect(closeItem?.label).toBe(tr("connectionGroup.closeConnections", { count: 2 }));
  });
});

it.each([false, true])("exposes SQL Server security creation only when writable (read-only: %s)", async (readOnly) => {
  const login: TreeNode = { id: "login", connectionId: "sql-test", type: "sqlserver-login", label: "reader_login", sqlServerPrincipal: { id: 21, disabled: true } };
  const logins: TreeNode = { id: "logins", connectionId: "sql-test", type: "sqlserver-logins", label: "sqlServerSecurity.logins", children: [login] };
  const roles: TreeNode = { id: "roles", connectionId: "sql-test", type: "sqlserver-roles", label: "sqlServerSecurity.serverRoles", children: [] };
  const root: TreeNode = { id: "security", connectionId: "sql-test", type: "sqlserver-security", label: "sqlServerSecurity.security", children: [logins, roles] };
  const { host, store } = await mountHost(root);
  vi.spyOn(store, "getConfig").mockReturnValue({ id: "sql-test", name: "Fixture", host: "fixture.invalid", port: 1433, username: "operator", password: "", db_type: "sqlserver", read_only: readOnly });
  store.treeNodes = [root];

  const loginItems = host.buildContextMenu(logins);
  expect(loginItems.some((item) => item.sidebarActionId === "sqlServerSecurity.newLogin")).toBe(!readOnly);
  expect(loginItems.some((item) => item.sidebarActionId === "contextMenu.refreshChildren")).toBe(true);
  expect(host.buildContextMenu(roles).some((item) => item.sidebarActionId === "sqlServerSecurity.newRole")).toBe(!readOnly);
  const properties = host.buildContextMenu(login).find((item) => item.sidebarActionId === "sqlServerSecurity.properties");
  expect(properties).toBeDefined();
  await properties?.action?.();
  expect(store.sqlServerSecuritySource).toEqual({ connectionId: "sql-test", kind: "login", principal: { id: 21, name: "reader_login" } });
});

it("opens the real database users dialog from either leaf and the database menu on read-only SQL Server connections", async () => {
  const database = "Sales:West";
  const db = (connectionId: string): TreeNode => ({ id: `${connectionId}:${database}`, type: "database", label: database, connectionId, database, children: buildSqlServerDatabaseTreeNodes(connectionId, database, ["security"]) });
  const first = db("sql-a");
  const second = db("sql-b");
  const { host, store } = await mountHost(first);
  store.connections = ["sql-a", "sql-b", "pg"].map((id) => ({ id, name: id, db_type: id === "pg" ? "postgres" : "sqlserver", host: "fixture.invalid", port: 1, username: "reader", password: "", read_only: true }));
  store.connectedIds = new Set(["sql-a", "sql-b", "pg"]);
  store.treeNodes = [first, second];
  const connect = vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
  const security = first.children!.find((child) => child.type === "sqlserver-database-security")!;
  const [users, roles] = security.children!;
  const manage = host.buildContextMenu(second).find((item) => item.sidebarActionId === "sqlServerDatabaseUsers.manage");
  expect(manage?.label).toBe(tr("sqlServerDatabaseUsers.manage"));
  expect(host.buildContextMenu({ ...first, connectionId: "pg" }).some((item) => item.sidebarActionId === "sqlServerDatabaseUsers.manage")).toBe(false);
  expect(host.buildContextMenu(first.children![0]!).some((item) => item.sidebarActionId === "sqlServerDatabaseUsers.manage")).toBe(false);

  function mockCatalog() {
    executeQuery.mockReset();
    executeQuery.mockResolvedValueOnce({ columns: ["database_name", "database_id", "updateability", "version"], rows: [[database, 12, "READ_ONLY", "16.0"]] });
    for (const columns of [
      ["name", "type_desc", "authentication", "default_schema", "create_date", "principal_id", "sid"],
      ["name", "is_fixed_role", "member_count", "principal_id", "sid"],
      ["role_name", "member_name"],
      ["name", "principal_id", "sid"],
    ]) {
      executeQuery.mockResolvedValueOnce({ columns, rows: [] });
    }
  }
  async function opened(connectionId: string, labelKey: string) {
    await vi.waitFor(
      () => {
        const dialog = document.querySelector('[role="dialog"]');
        expect(dialog?.textContent).toContain(tr("sqlServerDatabaseUsers.title", { database }));
        expect(dialog?.textContent).toContain(tr("sqlServerDatabaseUsers.readOnlyHint"));
        expect(dialog?.querySelector('[aria-pressed="true"]')?.textContent?.trim()).toBe(tr(labelKey));
        expect(executeQuery.mock.calls.length).toBeGreaterThan(0);
        expect(executeQuery.mock.calls.every(([id, db]) => id === connectionId && db === database)).toBe(true);
      },
      { timeout: 5000 },
    );
    return document.querySelector<HTMLElement>('[role="dialog"]')!;
  }

  host.toggleNode(security);
  expect(security.isExpanded).toBe(true);
  expect(connect).not.toHaveBeenCalled();
  useSettingsStore().editorSettings.sidebarActivation = "double";
  mockCatalog();
  host.handleRowClick(users!, 1);
  host.handleRowDoubleClick(users!, new MouseEvent("dblclick"));
  const dialog = await opened("sql-a", "sqlServerDatabaseUsers.users");
  mockCatalog();
  host.handleRowClick(roles!, 2);
  expect(await opened("sql-a", "sqlServerDatabaseUsers.roles")).toBe(dialog);
  dialog.querySelector<HTMLButtonElement>('[data-slot="dialog-close"]')!.click();
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());

  mockCatalog();
  let finishConnect!: () => void;
  connect.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finishConnect = resolve;
      }),
  );
  store.selectedTreeNodeId = roles!.id;
  host.handleRowKeydown(roles!, new KeyboardEvent("keydown", { key: "Enter" }));
  await manage!.action!();
  finishConnect();
  await opened("sql-b", "sqlServerDatabaseUsers.users");
});

const adminEntries = [
  ["connection", "sqlServerErrorLog", ["sp_enumerrorlogs", "sp_readerrorlog"]],
  ["connection", "sqlServerPerformance", ["dm_io_virtual_file_stats", "dm_exec_query_stats", "dm_os_wait_stats"]],
  ["database", "sqlServerDatabaseProperties", ["sys.databases", "sys.master_files"]],
  ["database", "sqlServerQueryStore", ["sys.database_query_store_options", "sys.query_store_runtime_stats"]],
  ["table", "sqlServerIndexMaintenance", ["OBJECT_ID(N'[sales].[Order]]Archive]')"]],
] as const;

it.each(adminEntries)("opens the %s menu's %s dialog on the right-clicked target", async (type, key, queries) => {
  const connectionId = "sql-b";
  const database = "Sales:West";
  const table = "Order]Archive";
  const target: TreeNode = { id: "target", type, label: "Display label", connectionId };
  if (type !== "connection") target.database = database;
  if (type === "table") Object.assign(target, { schema: "sales", objectName: table });
  const other: TreeNode = { ...target, id: "other", connectionId: "sql-a" };
  const { host, store } = await mountHost(other);
  store.connections = ["sql-a", connectionId, "pg"].map((id) => ({ id, name: id, db_type: id === "pg" ? "postgres" : "sqlserver", host: "fixture.invalid", port: 1, username: "reader", password: "", read_only: id === connectionId }));
  store.treeNodes = [other, target];
  store.activeConnectionId = other.connectionId!;
  store.selectedTreeNodeId = other.id;

  const menuId = `contextMenu.${key}`;
  const menu = host.buildContextMenu(target);
  const action = menu.find((item) => item.sidebarActionId === menuId);
  expect(action?.label).toBe(tr(menuId));
  const entryIds = menu.map((item) => item.sidebarActionId).filter((id) => adminEntries.some(([, name]) => id === `contextMenu.${name}`));
  expect(entryIds.sort()).toEqual(
    adminEntries
      .filter(([scope]) => scope === type)
      .map(([, name]) => `contextMenu.${name}`)
      .sort(),
  );
  for (const inapplicable of [{ ...target, connectionId: "pg" }, { ...target, type: "schema" as const }, ...(type === "table" ? [{ ...target, linkedServer: "Remote" }] : [])]) {
    expect(host.buildContextMenu(inapplicable).some((item) => item.sidebarActionId === menuId)).toBe(false);
  }
  host.buildContextMenu(other);

  executeQuery.mockReset().mockImplementation(async (_id, _database, sql: string) => {
    if (sql.includes("sp_enumerrorlogs")) return { columns: ["Archive #", "Date", "Log File Size (Byte)"], rows: [[0, "2026-01-01", 1024]] };
    if (sql.includes("sp_readerrorlog")) return { columns: ["LogDate", "ProcessInfo", "Text"], rows: [["2026-01-01", "spid1", "Fixture log entry"]] };
    if (sql.includes("FROM sys.databases"))
      return { columns: ["name", "state_desc", "recovery_model_desc", "compatibility_level", "collation_name", "is_read_only", "is_auto_close_on", "is_auto_shrink_on", "page_verify_option_desc"], rows: [[database, "ONLINE", "FULL", 150, null, false, false, false, "CHECKSUM"]] };
    if (sql.includes("FROM sys.master_files")) return { columns: ["file_id", "name", "type_desc", "physical_name", "size", "max_size", "growth", "is_percent_growth", "is_read_only", "database_name"], rows: [[1, "sales_data", "ROWS", "sales.mdf", 8192, -1, 128, false, false, database]] };
    if (sql.includes("dm_db_index_physical_stats")) return { columns: ["schema_name", "table_name", "index_id", "index_name", "type_desc", "fragmentation_percent", "page_count"], rows: [["sales", table, 1, "IX_orders", "CLUSTERED", 50, 12000]] };
    if (sql.includes("sys.database_query_store_options"))
      return { columns: ["actual_state_desc", "readonly_reason", "current_storage_size_mb", "max_storage_size_mb", "query_capture_mode_desc", "interval_length_minutes", "as_of_utc"], rows: [["READ_WRITE", 0, 10, 100, "AUTO", 60, "2026-01-05T12:00:00.000"]] };
    if (sql.includes("sys.query_store_runtime_stats")) return { columns: ["query_id", "query_sql_text", "executions", "avg_cpu_ms", "avg_duration_ms", "max_duration_ms", "first_seen", "last_seen", "plan_count"], rows: [] };
    return { columns: [], rows: [] };
  });
  await action!.action!();
  await vi.waitFor(
    () => {
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(tr(`${key}.title`, { database, table }));
      const calls = executeQuery.mock.calls;
      expect(calls).toHaveLength(queries.length);
      for (const query of queries) expect(calls.map(([id, db, sql]) => [id, db, sql])).toContainEqual([connectionId, type === "connection" ? "master" : database, expect.stringContaining(query)]);
    },
    { timeout: 5000 },
  );
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  if (key === "sqlServerDatabaseProperties" || key === "sqlServerIndexMaintenance") {
    expect(dialog.textContent).toContain(tr(`${key}.readOnlyHint`));
    const controls = key === "sqlServerDatabaseProperties" ? ["common.save"] : ["sqlServerIndexMaintenance.rebuild", "sqlServerIndexMaintenance.reorganize", "sqlServerIndexMaintenance.updateStatistics"];
    for (const id of controls) expect([...dialog.querySelectorAll("button")].find((button) => button.textContent?.trim() === tr(id))?.disabled).toBe(true);
  }
  if (key === "sqlServerErrorLog") expect([...dialog.querySelectorAll("button")].find((button) => button.textContent?.trim() === tr("common.refresh"))?.disabled).toBe(false);
  dialog.querySelector<HTMLButtonElement>('[data-slot="dialog-close"]')!.click();
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
});
