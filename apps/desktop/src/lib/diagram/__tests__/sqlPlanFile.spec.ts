import { DOMParser } from "@xmldom/xmldom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { downloadBinaryCellPayload } from "@/lib/dataGrid/binaryCellDownload";
import { MAX_SQL_PLAN_FILE_BYTES, readSqlPlanFile, saveSqlPlanFile } from "../sqlPlanFile";

vi.mock("@/lib/dataGrid/binaryCellDownload", () => ({ downloadBinaryCellPayload: vi.fn() }));

const ns = "http://schemas.microsoft.com/sqlserver/2004/07/showplan";
const stmt = (text: string, op: string) => `<StmtSimple StatementText="${text}"><QueryPlan><RelOp NodeId="0" PhysicalOp="${op}" /></QueryPlan></StmtSimple>`;
const doc = (body: string) => `<ShowPlanXML xmlns="${ns}"><BatchSequence><Batch><Statements>${body}</Statements></Batch></BatchSequence></ShowPlanXML>`;
const sample = doc(stmt("SELECT N'中文'", "Index Scan") + stmt("SELECT 2", "Sort"));

function utf16(text: string, little: boolean, bom: boolean) {
  const prefix = bom ? 2 : 0;
  const buffer = new ArrayBuffer(prefix + text.length * 2);
  const view = new DataView(buffer);
  if (bom) view.setUint16(0, 0xfeff, little);
  for (let i = 0; i < text.length; i++) view.setUint16(prefix + i * 2, text.charCodeAt(i), little);
  return buffer;
}

beforeEach(() => {
  vi.stubGlobal("DOMParser", DOMParser);
  vi.mocked(downloadBinaryCellPayload).mockResolvedValue({ kind: "browser-download", fileName: "sample.sqlplan" });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe("local SQL Server plan files", () => {
  it.each([
    ["utf-8", false],
    ["utf-8", true],
    ["utf-16le", true],
    ["utf-16le", false],
    ["utf-16be", true],
    ["utf-16be", false],
  ] as const)("opens %s (BOM %s), isolates repeated NodeIds and saves the original bytes", async (enc, bom) => {
    const xml = `<?xml version="1.0" encoding="${enc}"?>\r\n${sample}\r\n`;
    const bytes = enc === "utf-8" ? new TextEncoder().encode((bom ? "\uFEFF" : "") + xml).buffer : utf16(xml, enc === "utf-16le", bom);
    const file = await readSqlPlanFile(new File([bytes], "中文.sqlplan"));
    expect(file.xml).toBe(xml);
    expect(file.statements.map((s) => [s.text, s.nodes.map((n) => [n.id, n.nodeType])])).toEqual([
      ["SELECT N'中文'", [["0", "Index Scan"]]],
      ["SELECT 2", [["0", "Sort"]]],
    ]);
    expect(await saveSqlPlanFile(file.xml, file.bytes, file.name)).toBe(true);
    expect(downloadBinaryCellPayload).toHaveBeenCalledWith({ data: new Uint8Array(bytes), mimeType: "application/xml", extension: "sqlplan" }, "中文.sqlplan");
  });

  it.each(["UTF-16", "UTF-16BE", "UTF-8"])("encodes captured XML according to its %s declaration", async (encoding) => {
    const xml = `<?xml version='1.0' encoding='${encoding}'?>${sample}`;
    await saveSqlPlanFile(xml);
    const [payload, fileName] = vi.mocked(downloadBinaryCellPayload).mock.calls[0];
    const expected = encoding === "UTF-8" ? new TextEncoder().encode(xml) : new Uint8Array(utf16(xml, encoding === "UTF-16", true));
    expect(payload.data).toEqual(expected);
    expect(fileName).toBe("execution-plan.sqlplan");
  });

  it("preserves a statement without operators and isolates nested statement roots", async () => {
    const xml = doc(`<StmtSimple StatementText="outer"><QueryPlan><RelOp NodeId="0" PhysicalOp="Outer"><Statements>${stmt("inner", "Inner")}</Statements></RelOp></QueryPlan></StmtSimple><StmtSimple StatementText="no operators" />`);
    const plan = await readSqlPlanFile(new File([xml], "nested.sqlplan"));
    expect(plan.statements.map((s) => [s.text, s.nodes.map((n) => [n.nodeType, n.children.length])])).toEqual([
      ["outer", [["Outer", 0]]],
      ["inner", [["Inner", 0]]],
      ["no operators", []],
    ]);
  });

  it("rejects unsupported encodings, invalid documents and plans beyond the local limits", async () => {
    const read = (content: BlobPart) => readSqlPlanFile(new File([content], "bad.sqlplan"));
    await expect(read(`<?xml version='1.0' encoding='utf-16'?>${sample}`)).rejects.toMatchObject({ code: "encoding" });
    await expect(read(Uint8Array.of(0xff, 0xfe, 0x41))).rejects.toMatchObject({ code: "encoding" });
    for (const xml of ["", "<unrelated/>", sample.slice(0, -4), `<!DOCTYPE ShowPlanXML>${sample}`, sample.replace(ns, "urn:other")]) await expect(read(xml)).rejects.toMatchObject({ code: "invalid" });
    const arrayBuffer = vi.fn();
    await expect(readSqlPlanFile({ size: MAX_SQL_PLAN_FILE_BYTES + 1, arrayBuffer } as unknown as File)).rejects.toMatchObject({ code: "size" });
    expect(arrayBuffer).not.toHaveBeenCalled();
    await expect(read(doc("<x>".repeat(260) + "</x>".repeat(260)))).rejects.toMatchObject({ code: "complexity" });
  });

  it("distinguishes cancellation and read failures from successful file operations", async () => {
    vi.mocked(downloadBinaryCellPayload).mockResolvedValueOnce({ kind: "cancelled" });
    expect(await saveSqlPlanFile(sample)).toBe(false);
    await expect(
      readSqlPlanFile({
        size: 1,
        arrayBuffer: async () => {
          throw new Error("Read unavailable");
        },
      } as unknown as File),
    ).rejects.toMatchObject({ code: "read" });
  });
});
