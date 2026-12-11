// @vitest-environment happy-dom
import { createApp, h, nextTick, reactive, type App } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sqlServerDatabaseUsersEn } from "@/i18n/locales/sqlServerDatabaseUsers";
import { databaseUserContextSql } from "@/lib/database/sqlServerDatabaseUsers";
import SqlServerDatabaseUsersDialog from "../SqlServerDatabaseUsersDialog.vue";

const mocks = vi.hoisted(() => ({ query: vi.fn(), guard: vi.fn() }));
vi.mock("@/lib/backend/api", () => ({ executeQuery: mocks.query }));
vi.mock("@/lib/database/productionExecutionGuard", () => ({ executeWithProductionContextGuard: mocks.guard }));
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => store }));
vi.mock("../SqlServerDatabasePermissions.vue", () => ({
  default: {
    props: ["database", "principal", "kind", "connectionId"],
    template: "<output data-permission-subject>{{ connectionId }}/{{ database }}/{{ kind }}/{{ principal }}</output>",
  },
}));

const config = reactive({ id: "local", db_type: "sqlserver", name: "Fixture", read_only: false });
const store = { getConfig: () => config, connectedIds: new Set(["local"]), connectionStateRevision: () => 1, isConnectionClosedByUser: () => false, hasDisconnectInFlight: () => false };
const view = reactive({ connectionId: "local", database: "ERP", initialKind: "user" as "user" | "role", open: true });
let app: App;
const subject = () => document.querySelector("[data-permission-subject]")?.textContent;
const button = (name: string) => [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === name);
const writes = () => mocks.query.mock.calls.filter(([, , sql]) => /\b(?:CREATE USER|DROP USER|ALTER ROLE)\b/i.test(sql));
function rows(columns: string, values: unknown[][]) {
  return { columns: columns.split(","), rows: values };
}
function catalog(_connection: string, database: string, sql: string) {
  if (sql === databaseUserContextSql) return rows("database_name,database_id,updateability,version", [[database, database === "ERP" ? 8 : 9, "READ_WRITE", "16.0.1"]]);
  if (sql.startsWith("SELECT dp.name"))
    return rows("name,type_desc,authentication,default_schema,create_date,principal_id,sid", [
      ["reader", "SQL_USER", "INSTANCE", "dbo", "2026-12-10 01:00:00.000", 12, database === "ERP" ? "0xCA01" : "0xCB01"],
      ["writer", "SQL_USER", "INSTANCE", "dbo", "2026-12-10 01:00:00.000", 13, "0xCA02"],
    ]);
  if (sql.startsWith("SELECT r.name, r.is_fixed_role")) return rows("name,is_fixed_role,member_count,principal_id,sid", [["reporting", false, 1, 21, "0xF1"]]);
  if (sql.startsWith("SELECT r.name AS role_name")) return rows("role_name,member_name", [["reporting", "writer"]]);
  if (sql.startsWith("SELECT sp.name")) return rows("name,principal_id,sid", []);
  throw new Error(`Unexpected SQL in ${database}: ${sql}`);
}
async function mount() {
  app = createApp({ setup: () => () => h(SqlServerDatabaseUsersDialog, { ...view }) });
  app.use(createI18n({ legacy: false, locale: "en", missingWarn: false, fallbackWarn: false, messages: { en: { common: { refresh: "Refresh", close: "Close" }, sqlServerDatabaseUsers: sqlServerDatabaseUsersEn } } }));
  app.mount(document.body);
  await vi.waitFor(() => expect(subject()).toContain(`local/${view.database}/${view.initialKind}/`));
}
async function click(name: string) {
  const item = button(name);
  expect(item, name).toBeDefined();
  expect(item!.disabled, name).toBe(false);
  item!.click();
  await nextTick();
}
beforeEach(() => {
  Object.assign(view, { database: "ERP", initialKind: "user", open: true });
  config.read_only = false;
  mocks.query.mockReset().mockImplementation(async (id, database, sql) => catalog(id, database, sql));
  mocks.guard.mockReset().mockImplementation(({ execute }) => execute());
});
afterEach(() => {
  app?.unmount();
  document.body.replaceChildren();
});

it("disarms a drop on user change and on database change even when the new database has the same user name and ID", async () => {
  await mount();
  await click("Drop user");
  expect(button("Confirm drop of reader")).toBeDefined();
  await click("writer");
  expect(button("Confirm drop of reader")).toBeUndefined();
  await click("Drop user");
  expect(button("Confirm drop of writer")).toBeDefined();
  await click("reader");
  await click("Drop user");
  view.database = "Other";
  await vi.waitFor(() => expect(subject()).toBe("local/Other/user/reader"));
  expect(button("Confirm drop of reader")).toBeUndefined();
  expect(button("Drop user")).toBeDefined();
  expect(mocks.guard).not.toHaveBeenCalled();
  expect(writes()).toHaveLength(0);
});

it("does not submit an old database's drop when approval arrives after switching databases", async () => {
  let approve!: () => Promise<boolean>;
  mocks.guard.mockImplementation(
    (options) =>
      new Promise((resolve) => {
        approve = async () => {
          const result = await options.execute();
          resolve(result);
          return result;
        };
      }),
  );
  await mount();
  await click("Drop user");
  await click("Confirm drop of reader");
  const review = mocks.guard.mock.lastCall![0];
  expect(review.scope).toBe("database");
  expect(review.database).toBe("ERP");
  expect(review.reviewText).toContain("DB_ID() <> 8");
  expect(review.reviewText).toContain("sid = 0xca01");
  view.database = "Other";
  await vi.waitFor(() => expect(subject()).toBe("local/Other/user/reader"));
  expect(await approve()).toBe(false);
  expect(writes()).toHaveLength(0);
});

it("opens the requested role, shows its members and allows inspection on a read-only connection", async () => {
  view.initialKind = "role";
  config.read_only = true;
  await mount();
  expect(subject()).toBe("local/ERP/role/reporting");
  expect(document.querySelector("li")?.textContent).toBe("writer");
  await click("Users");
  expect(button("Drop user")?.disabled).toBe(true);
  expect(subject()).toBe("local/ERP/user/reader");
  expect(writes()).toHaveLength(0);
});

it("submits the reviewed membership batch once, and requires a catalog refresh after a lost response", async () => {
  await mount();
  mocks.query.mockImplementation(async (id, database, sql) => {
    if (sql.includes("ALTER ROLE")) throw new Error("Lost response");
    return catalog(id, database, sql);
  });
  document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain("Refresh the catalog"));
  expect(writes()).toHaveLength(1);
  const [id, db, sql] = writes()[0]!;
  expect([id, db]).toEqual(["local", "ERP"]);
  expect(sql).toBe(mocks.guard.mock.lastCall![0].reviewText);
  expect(sql).toContain("ALTER ROLE [reporting] ADD MEMBER [reader];");
  expect(subject()).toBeUndefined();
  await click("Refresh");
  await vi.waitFor(() => expect(subject()).toBe("local/ERP/user/reader"));
  expect(writes()).toHaveLength(1);
});

it("keeps visible users when the login catalog is denied, and clears them for a truncated principal catalog", async () => {
  mocks.query.mockImplementation(async (id, db, sql) => {
    if (sql.startsWith("SELECT sp.name")) throw new Error("No login visibility");
    return catalog(id, db, sql);
  });
  await mount();
  expect(document.body.textContent).toContain("Server logins could not be listed");
  mocks.query.mockImplementation(async (id, db, sql) => ({ ...catalog(id, db, sql), truncated: sql.startsWith("SELECT dp.name") }));
  await click("Refresh");
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain("Incomplete"));
  expect(subject()).toBeUndefined();
  expect(button("Drop user")).toBeUndefined();
  expect(writes()).toHaveLength(0);
});
