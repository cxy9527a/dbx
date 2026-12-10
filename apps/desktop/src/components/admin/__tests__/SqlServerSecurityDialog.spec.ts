// @vitest-environment happy-dom

import { createApp, nextTick, type App } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sqlServerSecurityEn } from "@/i18n/locales/sqlServerSecurity";
import type { SqlServerSecuritySource } from "@/lib/database/sqlServerSecurity";
import SqlServerSecurityDialog from "../SqlServerSecurityDialog.vue";

const mocks = vi.hoisted(() => ({
  getConfig: vi.fn(),
  executeQuery: vi.fn(),
  apply: vi.fn(),
  refresh: vi.fn(),
  close: vi.fn(),
  toast: vi.fn(),
  guard: vi.fn(),
}));
vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({ getConfig: mocks.getConfig, ensureConnected: async () => undefined, refreshSqlServerSecurityPrincipals: mocks.refresh }),
}));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock("@/lib/backend/api", () => ({ executeQuery: mocks.executeQuery, applySqlServerSecurity: mocks.apply }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
vi.mock("@/lib/database/productionExecutionGuard", () => ({ executeWithProductionContextGuard: mocks.guard }));

let app: App | undefined;
let host: HTMLDivElement;
const source = { connectionId: "sqlserver-fixture", kind: "login" } as const;
const reportLogin = { id: 12, name: "report_reader" };
const systemLogin = { id: 13, name: "service_account" };
const fixturePassword = ["Synthetic", 2, "NotASecret!"].join("-");

function button(text: string) {
  const item = [...document.querySelectorAll("button")].find((node) => node.textContent?.trim() === text);
  if (!item) throw new Error(`Missing button ${text}`);
  return item;
}

function field<T extends HTMLInputElement | HTMLSelectElement>(text: string): T {
  const label = [...document.querySelectorAll("label")].find((node) => node.textContent?.trim() === text);
  const input = label && (label.control || (label.htmlFor ? document.getElementById(label.htmlFor) : label.querySelector("input,select")));
  if (!input) throw new Error(`Missing field ${text}`);
  return input as T;
}

async function edit(label: string, value: string) {
  const input = field(label);
  input.value = value;
  input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  await nextTick();
  await nextTick();
}

async function selectTab(text: string) {
  const trigger = button(text);
  trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await nextTick();
  await vi.waitFor(() => expect(trigger.getAttribute("aria-selected")).toBe("true"));
  await vi.waitFor(() => expect(document.getElementById(trigger.getAttribute("aria-controls") ?? "")?.querySelector("label, fieldset, table, p")).not.toBeNull());
}

async function mount(target: SqlServerSecuritySource) {
  app = createApp(SqlServerSecurityDialog, { source: target, onClose: mocks.close });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en: { sqlServerSecurity: sqlServerSecurityEn } } }));
  host = document.createElement("div");
  document.body.append(host);
  app.mount(host);
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"] input:not([type="hidden"])')).not.toBeNull());
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.getConfig.mockReturnValue({ id: source.connectionId, db_type: "sqlserver", name: "Security fixture" });
  mocks.guard.mockImplementation(async ({ execute }) => execute());
  mocks.refresh.mockResolvedValue(undefined);
  mocks.apply.mockResolvedValue({ status: "applied" });
  mocks.executeQuery.mockImplementation(async (_id, _db, sql: string) => {
    let rows: unknown[][] = [];
    if (sql.includes("EngineEdition")) rows = [[3, "17.0.1000.1"]];
    else if (sql.includes("p.type = 'R' ORDER BY")) rows = [[4, "dbcreator", "R", "SERVER_ROLE", false, true, false]];
    else if (sql.includes("p.type <> 'R' ORDER BY"))
      rows = [
        [12, reportLogin.name, "S", "SQL_LOGIN", false, false, false, "master", "us_english", true, false],
        [13, systemLogin.name, "U", "WINDOWS_LOGIN", true, false, true, "master", "us_english"],
      ];
    else if (sql.includes("HAS_DBACCESS"))
      rows = [
        ["master", 1, 0, 1],
        ["Reporting", 1, 0, 7],
      ];
    else if (sql.includes("sys.syslanguages")) rows = [["us_english"]];
    else if (sql.includes("sys.server_permissions")) rows = [[100, null, null, "CONNECT SQL", "G", "fixture_grantor", 0]];
    else if (sql.includes("sys.database_principals")) rows = [[null, null, null, "db_datareader", false, true]];
    return { columns: [], rows };
  });
});

afterEach(() => {
  app?.unmount();
  host?.remove();
});

it("reviews a new login and mapping without exposing the password, and refreshes after one accepted write", async () => {
  await mount(source);
  expect([...document.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent)).toEqual(["General", "Server Roles", "User Mapping", "Securables", "Status"]);
  expect(button("Review changes").disabled).toBe(true);
  await edit("Login name", "fresh_login");
  await edit("New password", fixturePassword);
  await edit("Confirm password", fixturePassword);
  await selectTab("User Mapping");
  await edit("Database", "Reporting");
  await vi.waitFor(() => expect(document.body.textContent).toContain("Map this login to a database user"));
  field("Map this login to a database user").click();
  await nextTick();
  field("db_datareader").click();
  await nextTick();
  button("Review changes").click();
  await nextTick();
  expect(document.body.textContent).toContain("Create user fresh_login in Reporting");
  expect(document.body.textContent).not.toContain(fixturePassword);
  expect(mocks.apply).not.toHaveBeenCalled();
  button("Apply changes").click();
  await vi.waitFor(() => expect(mocks.refresh).toHaveBeenCalledWith(source.connectionId, "login"));
  expect(mocks.apply).toHaveBeenCalledTimes(1);
  expect(mocks.apply).toHaveBeenCalledWith(
    source.connectionId,
    expect.objectContaining({
      kind: "saveLogin",
      name: "fresh_login",
      password: fixturePassword,
      mappings: [{ database: "Reporting", user: "fresh_login", action: "create", defaultSchema: undefined, roles: [{ name: "db_datareader", add: true }] }],
    }),
  );
  expect(mocks.guard.mock.calls[0][0].reviewText).not.toContain(fixturePassword);
  expect(mocks.guard.mock.calls[0][0].scope).toBe("connection");
});

it("returns to the cleared password field after a TLS failure and keeps the selected roles for retry", async () => {
  mocks.apply.mockResolvedValueOnce({ status: "encryptionRequired" });
  await mount(source);
  await edit("Login name", "fresh_login");
  await edit("New password", fixturePassword);
  await edit("Confirm password", fixturePassword);
  await selectTab("Server Roles");
  field("dbcreator").click();
  await nextTick();
  button("Review changes").click();
  await nextTick();
  button("Apply changes").click();
  await vi.waitFor(() => expect(button("General").getAttribute("aria-selected")).toBe("true"));
  await vi.waitFor(() => expect(document.activeElement).toBe(field("New password")));
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("sslrootcert");
  expect(field("Login name").value).toBe("fresh_login");
  expect(field("New password").value).toBe("");
  expect(field("Confirm password").value).toBe("");
  expect(button("Review changes").disabled).toBe(true);
  expect(mocks.refresh).not.toHaveBeenCalled();
  await edit("New password", fixturePassword);
  await edit("Confirm password", fixturePassword);
  button("Review changes").click();
  await nextTick();
  button("Apply changes").click();
  await vi.waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1));
  expect(mocks.apply).toHaveBeenCalledTimes(2);
  expect(mocks.apply).toHaveBeenLastCalledWith(source.connectionId, expect.objectContaining({ roles: [{ name: "dbcreator", add: true }] }));
});

it.each(["encryptionRequired", "rejected", "serverError"] as const)("requires the current password again after %s if it was included in the first attempt", async (status) => {
  mocks.apply.mockResolvedValueOnce({ status, code: 18456 });
  await mount({ ...source, principal: reportLogin });
  field("Change password").click();
  await nextTick();
  await edit("New password", fixturePassword);
  await edit("Confirm password", fixturePassword);
  const currentPassword = fixturePassword.split("").reverse().join("");
  await edit("Current password (optional)", currentPassword);
  await selectTab("Server Roles");
  button("Review changes").click();
  await nextTick();
  button("Apply changes").click();
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')).not.toBeNull());
  await edit("New password", fixturePassword);
  await edit("Confirm password", fixturePassword);
  expect(button("Review changes").disabled).toBe(true);
  await edit("Re-enter current password", currentPassword);
  expect(button("Review changes").disabled).toBe(false);
});

it("keeps non-SQL logins read-only", async () => {
  await mount({ ...source, principal: systemLogin });
  expect(field("Login name").readOnly).toBe(true);
  await selectTab("Status");
  expect(field("Enabled").disabled).toBe(true);
  expect(field("CONNECT SQL").disabled).toBe(true);
  expect(document.body.textContent).not.toContain("Delete login");
  expect(mocks.apply).not.toHaveBeenCalled();
});

it("does not treat an unreadable mapping as permission to create a user", async () => {
  const executeQuery = mocks.executeQuery.getMockImplementation()!;
  mocks.executeQuery.mockImplementation((id, db, sql: string) => (sql.includes("sys.database_principals") ? Promise.resolve({ rows: [[null, null, null, null, false, false]] }) : executeQuery(id, db, sql)));
  await mount({ ...source, principal: reportLogin });
  await selectTab("User Mapping");
  await edit("Database", "Reporting");
  await vi.waitFor(() => expect(document.body.textContent).toContain("cannot verify the mapping"));
  expect(document.body.textContent).not.toContain("Map this login to a database user");
  expect(button("Review changes").disabled).toBe(true);
});

it("keeps the original grantor when revoking CONNECT SQL", async () => {
  await mount({ ...source, principal: reportLogin });
  await selectTab("Status");
  await edit("CONNECT SQL", "revoke");
  button("Review changes").click();
  await nextTick();
  expect(document.body.textContent).toContain("fixture_grantor");
  button("Apply changes").click();
  await vi.waitFor(() => expect(mocks.apply).toHaveBeenCalledWith(source.connectionId, expect.objectContaining({ connect: "revoke", connectGrantor: "fixture_grantor" })));
});

it("creates a custom server role with an explicitly selected SQL member", async () => {
  await mount({ ...source, kind: "role" });
  await edit("Role name", "report_access");
  expect(field(systemLogin.name).disabled).toBe(true);
  field(reportLogin.name).click();
  await nextTick();
  button("Review changes").click();
  await nextTick();
  button("Apply changes").click();
  await vi.waitFor(() => expect(mocks.apply).toHaveBeenCalledWith(source.connectionId, expect.objectContaining({ kind: "saveRole", name: "report_access", members: [{ name: reportLogin.name, add: true }] })));
  await vi.waitFor(() => expect(mocks.refresh).toHaveBeenCalledWith(source.connectionId, "role"));
});

it("does not retry an unconfirmed write or report it as applied", async () => {
  mocks.apply.mockRejectedValue(new Error("connection interrupted"));
  await mount({ ...source, principal: reportLogin });
  await selectTab("Status");
  field("Enabled").click();
  await nextTick();
  button("Review changes").click();
  await nextTick();
  button("Apply changes").click();
  await vi.waitFor(() => expect(document.body.textContent).toContain("Could not confirm the outcome"));
  expect(mocks.apply).toHaveBeenCalledWith(source.connectionId, expect.objectContaining({ principalId: reportLogin.id, enabled: false }));
  expect(mocks.refresh).not.toHaveBeenCalled();
  expect(mocks.close).not.toHaveBeenCalled();
  expect(document.body.textContent).not.toContain("Apply changes");
});
