// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { afterEach, expect, it, vi } from "vitest";
import { createApp, nextTick, type App } from "vue";
import DbxApp from "@/App.vue";
import i18n from "@/i18n";
import { shortcutSettingsForPreset } from "@/lib/editor/shortcutRegistry";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useSettingsStore } from "@/stores/settingsStore";

let app: App | undefined;
let host: HTMLElement;
afterEach(async () => {
  app?.unmount();
  await vi.dynamicImportSettled();
  host?.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it("reserves SSMS Ctrl+R for results before the first run and when the result grid has focus", async () => {
  const connection = { id: "ssms-fixture", name: "Fixture", db_type: "sqlserver", host: "fixture.invalid", port: 1433, username: "", database: "fixture", transport_layers: [] };
  const fetchMock = vi.fn(async (input: string) => {
    const { pathname } = new URL(input, window.location.href);
    if (pathname === "/api/connection/list") return Response.json([connection]);
    if (pathname === "/api/connection/is-open") return Response.json(true);
    if (pathname === "/api/version") return Response.json({ version: "0.0.0-test" });
    if (pathname === "/api/layout/sidebar") return Response.json(null);
    if (pathname === "/api/saved-sql") return Response.json({ files: [], folders: [] });
    return Response.json([]);
  });
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal(
    "EventSource",
    class extends EventTarget {
      close() {}
    },
  );
  const pinia = createPinia();
  setActivePinia(pinia);
  const connections = useConnectionStore();
  const query = useQueryStore();
  const restoreTabs = vi.spyOn(query, "initOpenTabs");
  host = document.createElement("div");
  document.body.append(host);
  app = createApp(DbxApp, { startupAuthentication: { required: false, authenticated: true, setup_required: false } })
    .use(pinia)
    .use(i18n);
  app.mount(host);
  await vi.waitFor(() => expect(restoreTabs).toHaveBeenCalled(), { timeout: 5000 });
  await restoreTabs.mock.results[0]!.value;
  useSettingsStore().updateEditorSettings({ shortcuts: shortcutSettingsForPreset("ssms") });
  connections.connectedIds.add(connection.id);
  const id = query.createTab(connection.id, connection.database, "Query", "query");
  const press = (target: HTMLElement, key: string) => {
    target.focus();
    const event = new KeyboardEvent("keydown", { key, ctrlKey: true, bubbles: true, cancelable: true });
    target.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  };
  const editorElement = () => host.querySelector<HTMLElement>("[data-query-editor-root] .cm-content");
  const pane = () => host.querySelector("[data-shared-result-surface]");
  await nextTick();
  await vi.dynamicImportSettled();
  await vi.waitFor(() => expect(editorElement()).not.toBeNull(), { timeout: 5000 });
  press(editorElement()!, "r");
  await nextTick();
  expect(host.querySelector(".editor-search-panel")).toBeNull();
  expect(pane()).toBeNull();

  query.tabs.find((tab) => tab.id === id)!.result = { columns: ["marker"], rows: [[222]], affected_rows: 0, execution_time_ms: 1 };
  await vi.waitFor(() => expect(pane()?.querySelector("[data-grid-root]")).toBeTruthy(), { timeout: 5000 });
  press(pane()!.querySelector<HTMLElement>("[data-grid-root]")!, "r");
  await nextTick();
  expect(pane()).toBeNull();
  press(editorElement()!, "r");
  await nextTick();
  expect(pane()).not.toBeNull();
  expect(fetchMock.mock.calls.some(([url]) => url.includes("/api/query/execute"))).toBe(false);
  press(editorElement()!, "h");
  await nextTick();
  expect(host.querySelectorAll(".editor-search-panel input")).toHaveLength(2);
});
