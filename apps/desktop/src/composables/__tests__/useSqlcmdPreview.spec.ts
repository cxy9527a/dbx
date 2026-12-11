// @vitest-environment happy-dom
import { createPinia, disposePinia, setActivePinia } from "pinia";
import { computed, ref } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSqlcmdPreview } from "@/composables/useSqlcmdPreview";
import { useSqlExecution } from "@/composables/useSqlExecution";
import { useConnectionStore } from "@/stores/connectionStore";
import { useHistoryStore } from "@/stores/historyStore";
import { useProductionSafetyStore } from "@/stores/productionSafetyStore";
import { useQueryStore } from "@/stores/queryStore";
import { useReadOnlyUnlockStore } from "@/stores/readOnlyUnlockStore";
import { useSettingsStore } from "@/stores/settingsStore";
import type { ConnectionConfig } from "@/types/database";

const mocks = vi.hoisted(() => ({ desktop: false, open: vi.fn(), read: vi.fn(), toast: vi.fn() }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => mocks.desktop }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: mocks.open }));
vi.mock("@/lib/backend/api", async (original) => ({ ...(await original<object>()), readExternalSqlFileSnapshot: mocks.read, connectionWriteUnlockState: vi.fn(async () => 0), unlockConnectionWrites: vi.fn(async () => 0) }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock("vue-i18n", async (original) => ({ ...(await original<object>()), useI18n: () => ({ t: (key: string) => key }) }));

let pinia: ReturnType<typeof createPinia>;
let input: HTMLInputElement;
beforeEach(() => {
  pinia = createPinia();
  setActivePinia(pinia);
  mocks.desktop = false;
  mocks.open.mockReset();
  mocks.read.mockReset();
  mocks.toast.mockReset();
  vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(function (this: HTMLInputElement) {
    input = this;
  });
});
afterEach(() => {
  disposePinia(pinia);
  vi.restoreAllMocks();
});

function setup(sql: string) {
  const queries = useQueryStore();
  const connections = useConnectionStore();
  connections.connections = [{ id: "server", name: "Test", db_type: "sqlserver", read_only: true, is_production: true } as ConnectionConfig];
  const id = queries.createTab("server", "db", "source.sql", "query", "dbo", sql, "catalog");
  const execute = vi.spyOn(queries, "executeCurrentSql").mockResolvedValue(undefined);
  vi.spyOn(useHistoryStore(), "add").mockResolvedValue(undefined);
  return { queries, connections, id, execute, prepare: useSqlcmdPreview(), tab: queries.tabs[0]! };
}

function choose(files: Record<string, string>) {
  const selected = Object.entries(files).map(([path, sql]) => {
    const file = new File([sql], path.split("/").pop()!);
    Object.defineProperty(file, "webkitRelativePath", { value: `working folder/${path}` });
    return file;
  });
  Object.defineProperty(input, "files", { value: selected });
  input.dispatchEvent(new Event("change"));
}

describe("SQLCMD editor preparation", () => {
  it("opens a separate query and passes the same expansion to read-only review, production review and ordinary execution", async () => {
    const script = ':setvar dir "nested folder"\n:r "$(dir)/setup.sql"';
    const { prepare, id, queries, connections, execute, tab } = setup(script);
    useSettingsStore().editorSettings.sqlVariableSubstitutionEnabled = true;
    const pending = prepare(id, script);
    choose({ "nested folder/setup.sql": '@set n = 7;\r\n:setvar table "dbo.客户"\r\n:r update.sql', "update.sql": "UPDATE $(TABLE) SET id = @n;\r\nGO 2" });
    await pending;
    const preview = queries.tabs.find((item) => item.id === queries.activeTabId)!;
    const sql = preview.sql;
    expect(sql.trim()).toBe("UPDATE dbo.客户 SET id = 7;\nGO 2");
    expect(preview).toMatchObject({ mode: "query", connectionId: "server", database: "db", catalog: "catalog", schema: "dbo" });
    expect(preview.externalSqlPath).toBeUndefined();
    expect(tab.sql).toBe(script);
    expect(queries.tabs).toHaveLength(2);
    expect(mocks.read).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    const unlock = useReadOnlyUnlockStore();
    const production = useProductionSafetyStore();
    expect(unlock.pending).toBeUndefined();
    expect(production.pending).toBeUndefined();
    const execution = useSqlExecution({ activeTab: computed(() => preview), activeConnection: computed(() => connections.connections[0]), executableSql: computed(() => preview.sql), activeOutputView: ref("result") });
    const run = execution.tryExecute(undefined, { tabId: preview.id });
    await vi.waitFor(() => expect(unlock.pending?.sql).toBe(sql));
    expect(execute).not.toHaveBeenCalled();
    await unlock.confirm(60);
    await vi.waitFor(() => expect(production.pending?.sql).toBe(sql));
    expect(execute).not.toHaveBeenCalled();
    production.confirm();
    await run;
    expect(execute).toHaveBeenCalledExactlyOnceWith(sql, expect.objectContaining({ tabId: preview.id }));
  });

  it("uses the external entry path and reads each picker-granted native file once with automatic decoding", async () => {
    mocks.desktop = true;
    const script = ':r "sub/文件 one.sql"\n:r child.sql';
    const { prepare, id, queries, tab, execute } = setup(script);
    tab.externalSqlPath = "C:\\work\\entry.sql";
    mocks.open.mockResolvedValueOnce("C:\\work\\sub\\文件 one.sql").mockResolvedValueOnce("C:\\work\\child.sql");
    mocks.read.mockResolvedValueOnce({ content: ":r child.sql" }).mockResolvedValueOnce({ content: "SELECT N'好';\r\nGO 2" });
    await prepare(id, script);
    expect(mocks.open.mock.calls.map(([options]) => options.defaultPath)).toEqual(["C:/work/sub/文件 one.sql", "C:/work/child.sql"]);
    expect(mocks.read.mock.calls).toEqual([
      ["C:\\work\\sub\\文件 one.sql", expect.any(Number), "auto"],
      ["C:\\work\\child.sql", expect.any(Number), "auto"],
    ]);
    expect(queries.tabs[1].sql).toBe("SELECT N'好';\nGO 2\nSELECT N'好';\nGO 2");
    expect(execute).not.toHaveBeenCalled();
  });

  it("rejects a native selection outside the entry's base before opening a snapshot", async () => {
    mocks.desktop = true;
    const { prepare, id, queries, tab, execute } = setup(":r child.sql");
    tab.externalSqlPath = "C:\\work\\entry.sql";
    mocks.open.mockResolvedValueOnce("C:\\other\\child.sql");
    await prepare(id, tab.sql);
    expect(mocks.toast).toHaveBeenCalledWith(expect.stringContaining("entry.sql:1: Cannot include child.sql"), expect.any(Number));
    expect(mocks.read).not.toHaveBeenCalled();
    expect(queries.tabs).toHaveLength(1);
    expect(execute).not.toHaveBeenCalled();
  });

  it.each(["closed tab", "removed connection", "disconnected", "different database", "different connection", "cancelled", "missing file", "unsupported command", "unknown variable"])("creates no preview and submits nothing on %s", async (scenario) => {
    const { prepare, id, queries, connections, tab, execute } = setup("SELECT 1;\nGO\n:r child.sql");
    connections.connectedIds.add("server");
    const pending = prepare(id, tab.sql);
    if (scenario === "closed tab") queries.tabs = [];
    if (scenario === "removed connection") connections.connections = [];
    if (scenario === "disconnected") connections.connectedIds.delete("server");
    if (scenario === "different database") tab.database = "elsewhere";
    if (scenario === "different connection") tab.connectionId = "elsewhere";
    if (scenario === "cancelled") input.dispatchEvent(new Event("cancel"));
    else if (scenario === "missing file") choose({ "other.sql": "SELECT 2" });
    else choose({ "child.sql": scenario === "unsupported command" ? "GO\n:out output.txt" : scenario === "unknown variable" ? "GO\nSELECT $(unknown)" : "SELECT 2;" });
    await pending;
    expect(queries.tabs.every((item) => item.id === id)).toBe(true);
    expect(mocks.toast).toHaveBeenCalledOnce();
    expect(mocks.read).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it("preserves the ordinary editor's variable setting and skips file prompts for a variable-only script", async () => {
    const { prepare, id, queries, tab } = setup(":setvar x 7\n@set n = 1;\nSELECT @n, $(x);");
    useSettingsStore().editorSettings.sqlVariableSubstitutionEnabled = false;
    await prepare(id, tab.sql);
    expect(queries.tabs[1].sql).toBe("@set n = 1;\nSELECT @n, 7;");
    expect(HTMLInputElement.prototype.click).not.toHaveBeenCalled();
  });
});
