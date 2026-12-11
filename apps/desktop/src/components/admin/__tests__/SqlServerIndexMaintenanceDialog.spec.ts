// @vitest-environment happy-dom
import { createApp, h, nextTick, reactive, type App } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Dialog from "../SqlServerIndexMaintenanceDialog.vue";

const mocks = vi.hoisted(() => ({ query: vi.fn(), approve: vi.fn() }));
vi.mock("@/lib/backend/api", () => ({ executeQuery: mocks.query }));
vi.mock("@/lib/database/productionExecutionGuard", () => ({ executeWithProductionContextGuard: mocks.approve }));
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ getConfig: (id: string) => ({ id, db_type: "sqlserver", read_only: false }), connectionStateRevision: () => 1 }) }));

const columns = ["schema_name", "table_name", "index_id", "index_name", "type_desc", "fragmentation_percent", "page_count"];
const rows = [
  ["dbo", "Orders", 1, "IX_Orders_1", "CLUSTERED", 40, 2000],
  ["dbo", "Orders", 2, "IX_Orders_2", "NONCLUSTERED", 8, 3000],
];
let app: App;
let source: { open: boolean; connectionId: string; database: string; schema: string; table: string };
let writes: Array<{ connection: string; database: string; sql: string }>;
const list = (data = rows) => ({ columns, rows: data, affected_rows: 0, execution_time_ms: 1 });
const button = (label: string) => [...document.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === `sqlServerIndexMaintenance.${label}`)!;
async function mount() {
  source = reactive({ open: true, connectionId: "first", database: "Sales", schema: "dbo", table: "Orders" });
  app = createApp({ render: () => h(Dialog, source) });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en: { sqlServerIndexMaintenance: { failed: "Index operation failed: {message}" } } }, missingWarn: false, fallbackWarn: false }));
  app.mount(document.body.appendChild(document.createElement("div")));
  await vi.waitFor(() => expect(document.body.textContent).toContain("IX_Orders_1"));
}
beforeEach(() => {
  vi.resetAllMocks();
  writes = [];
  mocks.approve.mockImplementation(async ({ execute }) => execute());
});
afterEach(() => {
  app?.unmount();
  document.body.replaceChildren();
});

it("stops a recommendation batch if the selected database changes after the first statement", async () => {
  let finish!: (value: ReturnType<typeof list>) => void;
  mocks.query.mockImplementation(async (connection: string, database: string, sql: string) => {
    if (sql.includes("dm_db_index_physical_stats")) return list(database === "Sales" ? rows : []);
    writes.push({ connection, database, sql });
    if (writes.length === 1)
      return new Promise((resolve) => {
        finish = resolve;
      });
    return list([]);
  });
  await mount();
  button("runRecommended").click();
  await vi.waitFor(() => expect(writes).toHaveLength(1));
  source.database = "Accounting";
  await nextTick();
  finish(list([]));
  await vi.waitFor(() => expect(button("runRecommended").disabled).toBe(true));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(writes).toEqual([{ connection: "first", database: "Sales", sql: "ALTER INDEX [IX_Orders_1] ON [dbo].[Orders] REBUILD;" }]);
});

it("reviews the whole batch and stops on a returned SQL error before the second index", async () => {
  mocks.query.mockImplementation(async (connection: string, database: string, sql: string) => {
    if (sql.includes("dm_db_index_physical_stats")) return list();
    writes.push({ connection, database, sql });
    return { ...list([]), execution_error: true, error: "Index maintenance was refused" };
  });
  await mount();
  button("runRecommended").click();
  await vi.waitFor(() => expect(document.body.textContent).toContain("Index maintenance was refused"));
  expect(mocks.approve).toHaveBeenCalledOnce();
  expect(mocks.approve.mock.calls[0]![0].reviewText).toBe("ALTER INDEX [IX_Orders_1] ON [dbo].[Orders] REBUILD;\nALTER INDEX [IX_Orders_2] ON [dbo].[Orders] REORGANIZE;");
  expect(writes).toHaveLength(1);
});

it("does not apply or retain rows after switching before production approval", async () => {
  let approved!: () => Promise<unknown>;
  mocks.approve.mockImplementation(async ({ execute }) => {
    approved = execute;
  });
  mocks.query.mockImplementation(async (connection: string, database: string, sql: string) => {
    if (sql.includes("dm_db_index_physical_stats")) return list(connection === "first" ? rows : []);
    writes.push({ connection, database, sql });
    return list([]);
  });
  await mount();
  button("rebuild").click();
  await vi.waitFor(() => expect(approved).toBeTypeOf("function"));
  source.connectionId = "second";
  await nextTick();
  await approved();
  expect(writes).toEqual([]);
  expect(document.body.textContent).not.toContain("IX_Orders_1");
});
