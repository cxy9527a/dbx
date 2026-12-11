// @vitest-environment happy-dom
import { DOMParser as XmlParser } from "@xmldom/xmldom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, h, nextTick, ref, type App } from "vue";
import { createI18n } from "vue-i18n";
import en from "@/i18n/locales/en";
import * as fileIO from "@/lib/diagram/sqlPlanFile";
import SqlPlanFileDialog from "../SqlPlanFileDialog.vue";

type Side = "baseline" | "candidate";
function statement(text: string, hash: string, operator: string, index: string, rows: number, actual: number) {
  return `<StmtSimple StatementType="SELECT" StatementText="${text}" QueryHash="${hash}"><QueryPlan>
    <RelOp NodeId="0" PhysicalOp="Sort"><Sort>
      <RelOp NodeId="1" PhysicalOp="${operator}" EstimateRows="${rows}" EstimatedTotalSubtreeCost="0.${rows}">
        <RunTimeInformation><RunTimeCountersPerThread Thread="0" ActualRows="${actual}" ActualExecutions="1" /></RunTimeInformation>
        <IndexScan><Object Schema="[dbo]" Table="[inventory]" Index="[${index}]" /></IndexScan>
      </RelOp>
    </Sort></RelOp></QueryPlan></StmtSimple>`;
}
function xml(...statements: string[]) {
  return `<ShowPlanXML xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan"><BatchSequence><Batch><Statements>${statements.join("")}</Statements></Batch></BatchSequence></ShowPlanXML>`;
}
const scan = statement("SELECT 1", "0xAB", "Index Scan", "ix_before", 8, 11);
const seek = statement("SELECT 9", "0xab", "Index Seek", "ix_after", 2, 0);
const other = statement("SELECT 2", "0xCD", "Table Scan", "ix_other", 1, 1);
const file = (name: string, contents: string) => new File([contents], `${name}.sqlplan`);

let app: App | undefined;
let t: (key: string) => string;
beforeEach(() => {
  vi.stubGlobal("DOMParser", XmlParser);
});
afterEach(() => {
  app?.unmount();
  app = undefined;
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mountDialog() {
  const open = ref(true);
  const i18n = createI18n({ legacy: false, locale: "en", messages: { en }, missingWarn: false, fallbackWarn: false });
  t = (key) => i18n.global.t(key);
  app = createApp({
    setup: () => () =>
      h(SqlPlanFileDialog, {
        open: open.value,
        "onUpdate:open": (next: boolean) => {
          open.value = next;
        },
      }),
  });
  const root = document.createElement("div");
  document.body.append(root);
  app.use(i18n).mount(root);
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
  return open;
}

function picker(side: Side) {
  return document.querySelector<HTMLInputElement>(`input[type="file"][id$="-${side}-file"]`)!;
}
function select(side: Side) {
  return document.querySelector<HTMLSelectElement>(`select[id$="-${side}-statement"]`);
}
async function pick(side: Side, selection?: File, waitForRead = true) {
  const input = picker(side);
  Object.defineProperty(input, "files", { configurable: true, value: selection ? [selection] : [] });
  input.dispatchEvent(new Event("change", { bubbles: true }));
  await nextTick();
  if (waitForRead) {
    await vi.waitFor(() => expect(input.closest("section")!.textContent).not.toContain(t("sqlPlanFile.reading")));
  }
}
async function chooseStatement(side: Side, index: number) {
  const input = select(side)!;
  input.value = String(index);
  input.dispatchEvent(new Event("change", { bubbles: true }));
  await nextTick();
}
async function click(label: string) {
  const button = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((el) => (el.getAttribute("aria-label") ?? el.textContent?.trim()) === label);
  if (!button || button.disabled) throw new Error(`No enabled button named ${label}`);
  button.click();
  await nextTick();
}

// Only the completion time is controlled. Dialog, viewer, comparison and all other reads are real.
function delayNextRead() {
  let finish!: (plan: fileIO.SqlPlanFile) => void;
  const promise = new Promise<fileIO.SqlPlanFile>((resolve) => {
    finish = resolve;
  });
  vi.spyOn(fileIO, "readSqlPlanFile").mockReturnValueOnce(promise);
  return async (result: fileIO.SqlPlanFile) => {
    finish(result);
    await promise;
    await nextTick();
  };
}

describe("offline SQL Server plan dialog", () => {
  it("pairs by hash, shows both operators and runtime metrics, and opens the original XML for either side", async () => {
    await mountDialog();
    expect(picker("candidate").disabled).toBe(true);
    const before = xml(scan, other);
    const after = xml(other, seek);
    await pick("baseline", file("before", before));
    expect(select("baseline")?.value).toBe("0");
    await pick("candidate", file("after", after));
    expect(select("candidate")?.value).toBe("1"); // The text differs, but the hash matches.

    const rows = document.querySelectorAll<HTMLTableRowElement>("table tbody tr");
    expect(rows).toHaveLength(1);
    const [path, left, right] = [...rows[0].cells].map((cell) => cell.textContent);
    expect(path).toContain("1.1");
    expect(path).toContain(t("sqlPlanFile.status.changed"));
    for (const value of ["Index Scan", "dbo.inventory", "ix_before", "0.8", "Actual Rows: 11"]) expect(left).toContain(value);
    for (const value of ["Index Seek", "ix_after", "0.2", "Actual Rows: 0"]) expect(right).toContain(value);
    const unchanged = document.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(unchanged.checked).toBe(false);
    unchanged.click();
    await nextTick();
    expect(document.querySelectorAll("table tbody tr")).toHaveLength(2);

    await click(t("sqlPlanFile.baseline.view"));
    expect(document.querySelector('[role="dialog"] section[id$="-workspace"]')?.textContent).toContain("Index Scan");
    await click("XML");
    expect(document.querySelector("pre")?.textContent).toBe(before);
    await click(t("sqlPlanFile.candidate.view"));
    await click("XML");
    expect(document.querySelector("pre")?.textContent).toBe(after);
    await click(t("explain.tree"));
    expect(document.querySelector('[role="dialog"] section[id$="-workspace"]')?.textContent).toContain("Index Seek");
  });

  it("requires manual pairing for ties and misses, keeps the last good selection on failure or cancellation, and clears the candidate", async () => {
    await mountDialog();
    await pick("baseline", file("before", xml(scan, other)));
    await pick("candidate", file("duplicates", xml(seek, seek)));
    expect(select("candidate")?.value).toBe("-1");
    expect(document.querySelector("table")).toBeNull();
    await chooseStatement("candidate", 1);
    expect(document.querySelector("table")).not.toBeNull();

    await pick("candidate", file("bad", "not a plan"));
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(t("sqlPlanFile.errors.invalid"));
    await pick("candidate", file("empty", ""));
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(t("sqlPlanFile.errors.empty"));
    picker("candidate").dispatchEvent(new Event("cancel", { bubbles: true }));
    await nextTick();
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(picker("candidate").closest("section")?.textContent).toContain(t("sqlPlanFile.cancelled"));
    expect(select("candidate")?.value).toBe("1");
    expect(document.querySelector("table")?.textContent).toContain("ix_after");

    await chooseStatement("baseline", 1);
    expect(select("candidate")?.value).toBe("-1"); // No candidate matches this baseline.
    await pick("candidate", file("replacement", xml(other)));
    expect(select("candidate")?.value).toBe("0");
    expect(document.querySelector("table")?.textContent).toContain(t("sqlPlanFile.noChanges"));
    await pick("baseline", file("new-baseline", xml(scan, other)));
    expect(select("baseline")?.value).toBe("0");
    expect(select("candidate")?.value).toBe("-1");
    await click(t("sqlPlanFile.clearCandidate"));
    expect(select("candidate")).toBeNull();
    expect(document.activeElement).toBe(picker("candidate"));
    expect(select("baseline")?.value).toBe("0");
  });

  it("discards late reads after replacement, clearing, and closing even if the dialog instance is reused", async () => {
    const open = await mountDialog();
    const lateFile = file("late", xml(other));
    const late = await fileIO.readSqlPlanFile(lateFile);
    const finishFirst = delayNextRead();
    await pick("baseline", lateFile, false);
    await pick("baseline", file("current", xml(scan)));
    await finishFirst(late);
    expect(picker("baseline").closest("section")?.textContent).toContain("current.sqlplan");

    const finishCleared = delayNextRead();
    await pick("candidate", lateFile, false);
    await click(t("sqlPlanFile.clearCandidate"));
    await finishCleared(late);
    expect(select("candidate")).toBeNull();

    const finishClosed = delayNextRead();
    await pick("baseline", lateFile, false);
    await click(t("common.close"));
    expect(open.value).toBe(false);
    open.value = true;
    await nextTick();
    await finishClosed(late);
    expect(select("baseline")).toBeNull();
    expect(picker("candidate").disabled).toBe(true);
  });
});
