// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, reactive } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { QueryResult, QueryTab, TabOutputView } from "@/types/database";

vi.mock("@/components/editor/QueryEditor.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/transfer/QueryResultTransferDialog.vue", () => ({ __esModule: true, default: { render: () => null } }));
vi.mock("@/components/grid/DataGrid.vue", () => ({ __esModule: true, default: { render: () => h("div", { "data-test": "data-grid" }) } }));

import ContentArea from "../ContentArea.vue";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";

const cleanups: Array<() => void> = [];
afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup());
  document.body.replaceChildren();
  window.localStorage?.clear();
});

async function mountResults(results: QueryResult[], activeIndex: number) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const connection = { id: "sqlserver", name: "SQL Server", db_type: "sqlserver" as const, host: "localhost", port: 1433, username: "", password: "" };
  useConnectionStore().connections = [connection];
  const tab = reactive<QueryTab>({ id: "query", title: "Query", connectionId: connection.id, database: "app", mode: "query", sql: "EXEC demo", isExecuting: false, results, result: results[activeIndex], activeResultIndex: activeIndex });
  useQueryStore().tabs.push(tab);
  const state = reactive({ view: "result" as TabOutputView });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const app = createApp(
    defineComponent({
      setup: () => () =>
        h(ContentArea, {
          activeTab: tab,
          activeConnection: connection,
          activeOutputView: state.view,
          hasExecutableSql: false,
          formatSqlRequest: null,
          compressSqlRequest: null,
          keywordCaseRequest: null,
          selectedSql: "",
          cursorPos: 0,
          resultOnly: true,
          blockDangerousRedisCommands: false,
          "onUpdate:activeOutputView": (_tabId: string, view: string) => {
            state.view = view as typeof state.view;
          },
        }),
    }),
  );
  app.use(pinia);
  app.use(createI18n({ legacy: false, locale: "en", messages: { en: { tabs: { resultN: "Result {n}", allResults: "All results ({count})" } } }, missingWarn: false, fallbackWarn: false }));
  app.mount(host);
  cleanups.push(() => app.unmount());
  await nextTick();
  await nextTick();
  return { host, state, tab };
}

describe("SQL Server messages in the result surface", () => {
  const message: QueryResult = { columns: ["Message"], rows: [["before notice"]], affected_rows: 0, execution_time_ms: 1, server_message: true };
  const data: QueryResult = { columns: ["Message"], rows: [["real data"]], affected_rows: 0, execution_time_ms: 1 };

  it("shows only three result tabs and preserves both message blocks in Messages", async () => {
    const { host, state } = await mountResults([message, data, { ...message, rows: [["after notice"]] }, { ...data, rows: [] }, data], 1);
    expect([...host.querySelectorAll(".result-set-scroll button")].map((button) => button.textContent?.trim())).toEqual(["Result 1", "Result 2", "Result 3"]);
    state.view = "messages";
    await nextTick();
    expect(host.textContent).toContain("before notice");
    expect(host.textContent).toContain("after notice");
    expect(host.textContent).not.toContain("real data");
  });

  it("shows loaded SQL Server rows as text across result sets and excludes internal key columns", async () => {
    const first = {
      ...data,
      columns: ["hidden", "a", "b"],
      rows: [
        [17, null, "x\ty"],
        [22, "", "two\nlines"],
      ],
      hidden_column_indexes: [0],
      has_more: true,
    };
    const second = { ...data, columns: ["label"], rows: [["<example>"]] };
    const { host, state } = await mountResults([first, message, second], 0);
    state.view = "messages";
    await nextTick();
    host.querySelector<HTMLButtonElement>('button[aria-label="tabs.resultText"]')!.click();
    await nextTick();
    const text = () => host.querySelector<HTMLTextAreaElement>('textarea[aria-label="tabs.resultText"]')!;
    expect(text().value).toBe('a\tb\n\\N\t"x\ty"\n\t"two\nlines"');
    expect(text().readOnly).toBe(true);
    expect(host.textContent).toContain("tabs.loadedResultText");
    host.querySelectorAll<HTMLButtonElement>(".result-set-scroll button")[1]!.click();
    await nextTick();
    expect(state.view).toBe("text");
    expect(text().value).toBe("label\n<example>");
    expect(host.textContent).not.toContain("tabs.loadedResultText");
  });

  it.each([false, true])("redirects restored message output without a fake grid (mixed=%s)", async (mixed) => {
    const { host, state } = await mountResults(mixed ? [message, data] : [message], 0);
    expect(state.view).toBe("messages");
    expect(host.textContent).toContain("before notice");
    expect(host.querySelector('[data-test="data-grid"]')).toBeNull();
  });
});

describe("live server output", () => {
  it("opens Messages while running and retains output after cancellation", async () => {
    const { host, state, tab } = await mountResults([], 0);
    tab.isExecuting = true;
    await nextTick();
    tab.liveQueryMessages = [{ severity: "NOTICE", message: "running output" }];
    await nextTick();
    expect(state.view).toBe("messages");
    expect(host.textContent).toContain("running output");
    tab.isExecuting = false;
    await nextTick();
    expect(host.textContent).toContain("running output");
    expect(host.querySelector('[data-test="data-grid"]')).toBeNull();
  });

  it("marks autoSwitchedToMessagesDuringExecution in tab uiState when live messages arrive (#11822)", async () => {
    const { state, tab } = await mountResults([], 0);
    tab.isExecuting = true;
    await nextTick();
    tab.liveQueryMessages = [{ severity: "INFO", message: "function info message" }];
    await nextTick();
    expect(state.view).toBe("messages");
    expect(useQueryStore().tabs.find((t) => t.id === tab.id)?.uiState?.autoSwitchedToMessagesDuringExecution).toBe(true);
  });

  it("clears autoSwitchedToMessagesDuringExecution when user explicitly selects an output view (#11822)", async () => {
    const { host, state, tab } = await mountResults([], 0);
    tab.isExecuting = true;
    await nextTick();
    tab.liveQueryMessages = [{ severity: "INFO", message: "function info message" }];
    await nextTick();
    expect(state.view).toBe("messages");
    expect(useQueryStore().tabs.find((t) => t.id === tab.id)?.uiState?.autoSwitchedToMessagesDuringExecution).toBe(true);

    tab.result = { columns: ["val"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 };
    tab.results = [tab.result];
    await nextTick();

    const buttons = host.querySelectorAll<HTMLButtonElement>("[data-query-result-view-switcher] button");
    buttons[0]?.click();
    await nextTick();
    expect(state.view).toBe("result");
    expect(useQueryStore().tabs.find((t) => t.id === tab.id)?.uiState?.autoSwitchedToMessagesDuringExecution).toBe(false);
  });
});
