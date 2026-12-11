// @vitest-environment happy-dom

import { createApp, nextTick, reactive, type App } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, expect, it, vi } from "vitest";
import { sqlServerLinkedServerEn } from "@/i18n/locales/sqlServerLinkedServer";
import type { SqlServerLinkedServerRequest } from "@/lib/sqlserver/sqlServerLinkedServer";
import SqlServerLinkedServerDialog from "../SqlServerLinkedServerDialog.vue";

type CreateRequest = Extract<SqlServerLinkedServerRequest, { kind: "create" }>;
const mocks = vi.hoisted(() => ({
  preview: vi.fn(async (_request: CreateRequest) => "fixture script"),
  apply: vi.fn(async (_id: string, _request: CreateRequest) => ({ status: "applied" })),
  details: vi.fn(),
  access: vi.fn(async () => ({ columns: ["full_visibility"], rows: [[1]] })),
}));
vi.mock("@/lib/backend/api", () => ({
  executeQuery: mocks.access,
  previewSqlServerLinkedServerScript: mocks.preview,
  applySqlServerLinkedServer: mocks.apply,
  getSqlServerLinkedServerDetails: mocks.details,
}));
vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({ getConfig: (id: string) => ({ read_only: id === "readonly" }), ensureConnected: vi.fn(), loadSqlServerLinkedServers: vi.fn() }),
}));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

let app: App;
let host: HTMLDivElement;
const providerString = 'VendorExtension="fixture-secret-first;fixture-secret-second";Opaque=fixture-secret-third';

async function mount(server: string | null, connectionId = server ? "readonly" : "new") {
  host = document.createElement("div");
  document.body.append(host);
  const source = reactive({ connectionId, server });
  app = createApp(SqlServerLinkedServerDialog, { source });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en: { sqlServerLinkedServer: sqlServerLinkedServerEn } } }));
  app.mount(host);
  await vi.waitFor(() => expect(document.querySelector(server ? "dl" : "#dbx-linked-name")).not.toBeNull());
  return source;
}

afterEach(() => {
  app.unmount();
  host.remove();
  vi.clearAllMocks();
});

async function click(label: string) {
  const button = [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);
  if (!button || button.disabled) throw new Error(`Unavailable button ${label}`);
  button.click();
  await nextTick();
}

async function fill(selector: string, value: string) {
  const input = document.querySelector<HTMLInputElement | HTMLSelectElement>(selector)!;
  input.value = value;
  input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  await nextTick();
}

it.each(["denied", "truncated", "empty"])("distinguishes an unavailable provider inventory from a confirmed empty one: %s", async (state) => {
  const catalog = { columns: ["Provider Name", "Parse Name", "Provider Description"], rows: [] };
  mocks.access.mockResolvedValueOnce({ columns: ["supports_transaction_promotion"], rows: [[0]] });
  mocks.access.mockResolvedValueOnce({ ...catalog, ...(state === "denied" ? { execution_error: true } : state === "truncated" ? { truncated: true } : {}) });
  await mount(null);
  await fill("#dbx-linked-type", "other");
  expect(document.body.textContent?.includes(sqlServerLinkedServerEn.create.providersUnavailable)).toBe(state !== "empty");
  expect(mocks.apply).not.toHaveBeenCalled();
});

it("masks the preview payload and preserves the original values for Create", async () => {
  await mount(null);
  await fill("#dbx-linked-name", "fixture-server");
  await fill("#dbx-linked-type", "other");
  await fill("#dbx-linked-provider", "MSOLEDBSQL");
  await fill("#dbx-linked-provstr", providerString);
  await fill("#dbx-linked-default", "remote");
  await fill("#dbx-linked-remote-user", "default-user");
  await fill("#dbx-linked-remote-password", "fixture-secret-default");
  await click("Add mapping");
  await fill('[placeholder="Local login"]', "local-user");
  await fill('[placeholder="Remote login"]', "remote-user");
  await fill('[placeholder="Remote password"]', "fixture-secret-mapped");
  await click("Script");
  expect(mocks.apply).not.toHaveBeenCalled();
  expect(mocks.preview).toHaveBeenCalledTimes(1);
  const preview = mocks.preview.mock.calls[0][0];
  expect(JSON.stringify(preview)).not.toContain("fixture-secret");

  await click("Create");
  expect(mocks.apply).toHaveBeenCalledTimes(1);
  const [id, saved] = mocks.apply.mock.calls[0];
  expect(id).toBe("new");
  expect(saved).toMatchObject({
    name: "fixture-server",
    providerString,
    logins: [
      { localLogin: null, remoteUser: "default-user", remotePassword: "fixture-secret-default" },
      { localLogin: "local-user", remoteUser: "remote-user", remotePassword: "fixture-secret-mapped" },
    ],
  });
  expect(preview).toEqual({ ...saved, providerString: "********", logins: saved.logins.map((login) => ({ ...login, remotePassword: "********" })) });
});

const promotion = "remoteProcTransactionPromotion";
const capability = { columns: ["supports_transaction_promotion"], rows: [[1]] };
const createPromotion = "#dbx-linked-promotion";
const existingPromotion = "#dbx-linked-existing-promotion";

it.each(["", "true", "false"])("creates with transaction promotion choice '%s'", async (choice) => {
  mocks.access.mockResolvedValueOnce(capability);
  await mount(null);
  expect(mocks.access).toHaveBeenCalledWith("new", "master", "SELECT CASE WHEN EXISTS (SELECT 1 FROM sys.all_columns WHERE object_id = OBJECT_ID(N'sys.servers') AND name = N'is_remote_proc_transaction_promotion_enabled') THEN 1 ELSE 0 END AS supports_transaction_promotion");
  expect(document.querySelector<HTMLSelectElement>(createPromotion)?.value).toBe("");
  await fill("#dbx-linked-name", catalog.name);
  await fill(createPromotion, choice);
  await click("Script");
  await click("Create");
  for (const request of [mocks.preview.mock.calls[0][0], mocks.apply.mock.calls[0][1]]) {
    expect(request.options.filter((option) => option.name === promotion)).toEqual(choice ? [{ name: promotion, value: choice }] : []);
  }
});

it.each([{ ...capability, rows: [[0]] }, { ...capability, columns: ["wrong"] }, { ...capability, rows: [[1], [1]] }, { ...capability, rows: [[1, 1]] }, { ...capability, execution_error: true }, { ...capability, truncated: true }, { ...capability, has_more: true }, null])(
  "keeps creation available when the capability probe is inconclusive (%j)",
  async (result) => {
    if (result) mocks.access.mockResolvedValueOnce(result);
    else mocks.access.mockRejectedValueOnce(new Error("fixture"));
    await mount(null);
    expect(document.querySelector(createPromotion)).toBeNull();
    await fill("#dbx-linked-name", catalog.name);
    await click("Create");
    expect(mocks.apply.mock.calls[0][1].options.some(({ name }) => name === promotion)).toBe(false);
  },
);

it("ignores a late capability result after switching connections", async () => {
  let finish!: (value: typeof capability) => void;
  mocks.access.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const source = await mount(null);
  source.connectionId = "another-fixture";
  finish(capability);
  await nextTick();
  expect(document.querySelector(createPromotion)).toBeNull();
  expect(button("Script")).toBeUndefined();
});

it.each([true, false])("reads promotion %s and submits only its change", async (current) => {
  mocks.details.mockResolvedValue({ ...catalog, options: { [promotion]: current } });
  await mount(catalog.name, "write");
  await click("Server Options");
  const toggle = document.querySelector<HTMLButtonElement>(existingPromotion)!;
  expect(toggle.getAttribute("aria-checked")).toBe(String(current));
  expect(button("Save options")?.disabled).toBe(true);
  await click("Script");
  expect(mocks.preview.mock.calls[0][0].options).toContainEqual({ name: promotion, value: String(current) });
  toggle.click();
  await nextTick();
  await click("Script");
  expect(mocks.preview.mock.calls[1][0].options).toContainEqual({ name: promotion, value: String(!current) });
  await click("Save options");
  expect(mocks.apply).toHaveBeenCalledWith("write", { kind: "saveOptions", name: catalog.name, options: [{ name: promotion, value: String(!current) }] });
});

it.each([{}, { [promotion]: null }])("omits unavailable promotion in properties and reconstruction", async (options) => {
  mocks.details.mockResolvedValue({ ...catalog, options });
  await mount(catalog.name, "write");
  await click("Server Options");
  expect(document.querySelector(existingPromotion)).toBeNull();
  await click("Script");
  expect(mocks.preview.mock.calls[0][0].options.some(({ name }) => name === promotion)).toBe(false);
});

it("shows a disabled promotion switch for a read-only connection", async () => {
  mocks.details.mockResolvedValue({ ...catalog, options: { [promotion]: true } });
  await mount(catalog.name);
  await click("Server Options");
  expect(document.querySelector<HTMLButtonElement>(existingPromotion)?.disabled).toBe(true);
  expect(button("Save options")).toBeUndefined();
});

it("omits provider-only fields after switching back to SQL Server", async () => {
  await mount(null);
  await fill("#dbx-linked-name", "fixture-server");
  await fill("#dbx-linked-type", "other");
  await fill("#dbx-linked-provider", "FixtureProvider");
  await fill("#dbx-linked-datasource", "fixture-source");
  await fill("#dbx-linked-catalog", "fixture-catalog");
  await fill("#dbx-linked-location", "fixture-location");
  await fill("#dbx-linked-provstr", providerString);
  await fill("#dbx-linked-type", "sqlserver");
  await click("Script");
  await click("Create");
  const hidden = { product: "SQL Server", provider: null, dataSource: null, catalog: null, location: null, providerString: null };
  expect(mocks.preview.mock.calls[0][0]).toMatchObject(hidden);
  expect(mocks.apply.mock.calls[0][1]).toMatchObject(hidden);
});

const modes = ["self", "none", "withoutSecurityContext", "remote"] as const;
const catalog = {
  status: "available",
  name: "fixture-server",
  options: { dataAccess: true, rpc: false, rpcOut: true, collationCompatible: false, usesRemoteCollation: true, connectTimeout: 0, queryTimeout: 45 },
  providers: [],
  logins: [],
};
const button = (label: string) => [...document.querySelectorAll("button")].find((el) => el.textContent?.trim() === label);

function expectSourceError(field: "provider" | "product", message: string) {
  const input = document.querySelector(`#dbx-linked-${field}`)!;
  expect(input.getAttribute("aria-invalid")).toBe("true");
  const error = document.getElementById(input.getAttribute("aria-describedby")!);
  expect(error?.textContent).toContain(message);
  expect(error?.textContent).not.toContain("fixture-secret");
  for (const label of ["Script", "Create"]) {
    const action = button(label)!;
    expect(action.disabled).toBe(true);
    action.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  }
  expect(mocks.preview).not.toHaveBeenCalled();
  expect(mocks.apply).not.toHaveBeenCalled();
}

it.each([
  ["datasource", "dataSource", "fixture-source"],
  ["location", "location", "fixture-location"],
  ["provstr", "providerString", providerString],
  ["catalog", "catalog", "fixture-catalog"],
  ["product", "product", "Vendor's SQLServer"],
] as const)("requires an explicit provider for %s before Script or Create", async (id, key, value) => {
  await mount(null);
  await fill("#dbx-linked-name", catalog.name);
  await fill("#dbx-linked-type", "other");
  await fill(`#dbx-linked-${id}`, value);
  expectSourceError("provider", "Choose a provider");
  await fill("#dbx-linked-provider", "FixtureProvider");
  await click("Script");
  await click("Create");
  expect(mocks.preview.mock.calls[0][0]).toMatchObject({ provider: "FixtureProvider", [key]: key === "providerString" ? "********" : value });
  expect(mocks.apply.mock.calls[0][1]).toMatchObject({ provider: "FixtureProvider", [key]: value });
});

it.each(["SQL Server", "Vendor sQl SeRvEr Edition"])("blocks the reserved product %s with a provider", async (product) => {
  await mount(null);
  await fill("#dbx-linked-name", catalog.name);
  await fill("#dbx-linked-type", "other");
  await fill("#dbx-linked-provider", "MSOLEDBSQL");
  await fill("#dbx-linked-product", product);
  expectSourceError("product", "SQL Server");
  await fill("#dbx-linked-product", "");
  await click("Script");
  await click("Create");
  expect(mocks.preview.mock.calls[0][0]).toMatchObject({ provider: "MSOLEDBSQL", product: null });
  expect(mocks.apply.mock.calls[0][1]).toEqual(mocks.preview.mock.calls[0][0]);
});

it.each(["", "sQl SeRvEr"])("allows a provider-free shortcut with product '%s'", async (product) => {
  await mount(null);
  await fill("#dbx-linked-name", catalog.name);
  await fill("#dbx-linked-type", "other");
  await fill("#dbx-linked-product", product);
  await fill("#dbx-linked-datasource", "  ");
  await click("Script");
  await click("Create");
  expect(mocks.preview.mock.calls[0][0]).toMatchObject({ product: product || null, provider: null, dataSource: null });
  expect(mocks.apply.mock.calls[0][1]).toEqual(mocks.preview.mock.calls[0][0]);
});

const shortcut = { product: "SQL Server", provider: "SQLNCLI", dataSource: catalog.name, location: null, providerString: null, catalog: null };

it.each(["SQLNCLI", "MSOLEDBSQL"])("rebuilds a SQL Server shortcut with resolved provider %s", async (provider) => {
  mocks.details.mockResolvedValue({ ...catalog, ...shortcut, provider });
  await mount(catalog.name);
  await click("Script");
  expect(mocks.preview.mock.calls[0][0]).toMatchObject({ ...shortcut, provider: null, dataSource: null, logins: [{ localLogin: null, remove: true, remotePassword: null }] });
  expect(mocks.apply).not.toHaveBeenCalled();
});

it.each([{ dataSource: "fixture-remote" }, { location: "fixture-location" }, { catalog: "fixture-catalog" }, { providerString: "********" }, { provider: "FixtureProvider" }, { provider: "" }, { product: "Vendor SQL" }])("retains explicit catalog settings %j in the rebuild", async (overrides) => {
  const fields = { ...shortcut, ...overrides };
  mocks.details.mockResolvedValue({ ...catalog, ...fields });
  await mount(catalog.name);
  await click("Script");
  const request = mocks.preview.mock.calls[0][0];
  expect(request).toMatchObject({ ...fields, product: fields.product === "SQL Server" ? null : fields.product });
  expect(request.options).toContainEqual({ name: "queryTimeout", value: "45" });
  expect(mocks.apply).not.toHaveBeenCalled();
});

it("requires the local principal on each additional mapping", async () => {
  await mount(null);
  await fill("#dbx-linked-name", catalog.name);
  await fill("#dbx-linked-default", "none");
  await click("Add mapping");
  await fill('[placeholder="Local login"]', " ");
  await fill('[placeholder="Remote login"]', "named");
  await fill('[placeholder="Remote password"]', "synthetic-only");
  expect(button("Script")?.disabled).toBe(true);
  expect(button("Create")?.disabled).toBe(true);
  expect(mocks.apply).not.toHaveBeenCalled();
  await fill('[placeholder="Local login"]', "local");
  await click("Create");
  expect(mocks.apply.mock.calls[0][1].logins.map((row) => [row.localLogin, row.remove])).toEqual([
    [null, true],
    ["local", false],
  ]);
});

it.each(modes)("previews and submits the explicit %s default", async (mode) => {
  await mount(null);
  await fill("#dbx-linked-name", catalog.name);
  const select = document.querySelector<HTMLSelectElement>("#dbx-linked-default")!;
  expect(select.value).toBe("self");
  expect([...select.options].map((option) => option.value)).toEqual(modes);
  await fill("#dbx-linked-default", mode);
  if (mode === "remote") {
    expect(button("Create")?.disabled).toBe(true);
    expect(button("Script")?.disabled).toBe(true);
    await fill("#dbx-linked-remote-user", "test-user");
    await fill("#dbx-linked-remote-password", "fixture-value");
  }
  const login = { localLogin: null, remove: mode === "none", usesSelf: mode === "self" || mode === "none", ...(mode === "withoutSecurityContext" && { withoutSecurityContext: true }), remoteUser: mode === "remote" ? "test-user" : null, remotePassword: mode === "remote" ? "fixture-value" : null };
  await click("Script");
  expect(mocks.preview.mock.calls[0][0].logins).toEqual([{ ...login, remotePassword: mode === "remote" ? "********" : null }]);
  expect(mocks.apply).not.toHaveBeenCalled();
  await click("Create");
  expect(mocks.apply.mock.calls[0][1].logins).toEqual([login]);
});

it.each(["self", "withoutSecurityContext"])("requires an explicit change to add a global %s mapping", async (mode) => {
  mocks.details.mockResolvedValue(catalog);
  await mount(catalog.name, "write");
  await click("Security");
  expect(button("Save logins")?.disabled).toBe(true);
  await click("Script");
  expect(mocks.preview.mock.calls[0][0].logins).toMatchObject([{ localLogin: null, remove: true }]);
  await fill("#dbx-linked-global-change", "remote");
  expect(button("Save logins")?.disabled).toBe(true);
  await fill("#dbx-linked-global-change", mode);
  await click("Script");
  const expected = [{ localLogin: null, remove: false, usesSelf: mode === "self", remoteUser: null, remotePassword: null, ...(mode === "withoutSecurityContext" && { withoutSecurityContext: true }) }];
  expect(mocks.preview.mock.calls[1][0].logins).toEqual(expected);
  expect(mocks.apply).not.toHaveBeenCalled();
  await click("Save logins");
  expect(mocks.apply).toHaveBeenCalledWith("write", { kind: "saveLogins", name: catalog.name, logins: expected });
});

it.each(["filtered", "failed"])("blocks reconstruction and mapping changes with %s catalog visibility", async (kind) => {
  mocks.details.mockResolvedValue({ ...catalog, loginsReason: kind === "failed" ? "denied" : null });
  if (kind === "filtered") mocks.access.mockResolvedValueOnce({ columns: ["full_visibility"], rows: [[0]] });
  await mount(catalog.name, "write");
  await click("Security");
  expect(button("Save logins")).toBeUndefined();
  expect(button("Script")?.disabled).toBe(true);
  button("Script")!.click();
  expect(mocks.preview).not.toHaveBeenCalled();
  expect(mocks.apply).not.toHaveBeenCalled();
});

it("rebuilds catalog mappings with and without a remote account", async () => {
  mocks.details.mockResolvedValue({
    ...catalog,
    logins: [
      { localLogin: null, usesSelfCredential: false, remoteName: null },
      { localLogin: "local", usesSelfCredential: false, remoteName: "remote" },
    ],
  });
  await mount(catalog.name);
  await click("Security");
  expect(document.body.textContent).toContain("No remote account (password unverified)");
  expect(button("Save logins")).toBeUndefined();
  await click("Script");
  expect(mocks.preview.mock.calls[0][0].logins).toEqual([
    { localLogin: null, usesSelf: false, remove: false, withoutSecurityContext: true, remoteUser: null, remotePassword: null },
    { localLogin: "local", usesSelf: false, remove: false, remoteUser: "remote", remotePassword: "********" },
  ]);
});

it("masks the provider string in a read-only properties preview and preserves null passwords", async () => {
  mocks.details.mockResolvedValue({ ...catalog, provider: "MSOLEDBSQL", providerString, logins: [{ localLogin: null, usesSelfCredential: true, remoteName: null }] });
  await mount("fixture-server");
  await click("Script");
  expect(mocks.preview).toHaveBeenCalledTimes(1);
  const preview = mocks.preview.mock.calls[0][0];
  expect(JSON.stringify(preview)).not.toContain("fixture-secret");
  expect(preview).toMatchObject({ name: "fixture-server", providerString: "********", logins: [{ usesSelf: true, remotePassword: null }] });
  expect(mocks.apply).not.toHaveBeenCalled();
});
