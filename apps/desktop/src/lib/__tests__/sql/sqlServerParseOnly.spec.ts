import { beforeEach, describe, expect, it, vi } from "vitest";
import { analyzeSqlEditor } from "@/lib/backend/api";
import { parseSqlServerEditor } from "@/lib/sql/sqlServerParseOnly";
import type { SqlEditorAnalysis } from "@/types/database";

vi.mock("@/lib/backend/api", () => ({ analyzeSqlEditor: vi.fn() }));
const analyze = vi.mocked(analyzeSqlEditor);
const clean: SqlEditorAnalysis = { references: { tables: [], columns: [] }, syntax: [] };
const current = () => true;

beforeEach(() => analyze.mockReset().mockResolvedValue(clean));

describe("SQL Server editor Parse", () => {
  it("checks each GO batch once and preserves comments, quotes, brackets and whitespace", async () => {
    const first = ["SELECT 'a''b", "GO", "c', [a]]", "GO", 'b], "a""', "GO", 'b";', "/* outer /* nested */", "GO", "*/", ""].join("\r\n");
    const last = " SET PARSEONLY OFF; SELECT 42;";
    const sql = `GO\r\n${first}  gO 999 -- repeat\r\nGO /* empty */\r\n${last}`;
    await expect(parseSqlServerEditor(sql, [{ from: 5, to: 5 }], current)).resolves.toEqual({ kind: "parsed" });
    expect(analyze.mock.calls).toEqual([
      [first, "sqlserver"],
      [last, "sqlserver"],
    ]);
  });

  it("joins disjoint selections and projects scalar positions through GO, CRLF and omitted text", async () => {
    const parts = ["SELECT 1;", "go 2 -- separator", "SELECT N'\u{1f600}', )"];
    const sql = `ignored ${parts[0]}\r\nskip\r\n${parts[1]}\r\nmore\r\n  ${parts[2]} unselected`;
    const ranges = parts.map((part) => ({ from: sql.indexOf(part), to: sql.indexOf(part) + part.length }));
    const column = Array.from(parts[2]!).length;
    analyze.mockResolvedValueOnce(clean).mockResolvedValueOnce({ syntax: [{ message: `Unexpected ) at Line: 1, Column: ${column}`, severity: "error", span: { start_line: 1, start_column: column, end_line: 1, end_column: column } }] });
    await expect(parseSqlServerEditor(sql, [...ranges.reverse(), { from: 1, to: 1 }], current)).resolves.toEqual({ kind: "unverified", offset: sql.indexOf(")"), message: "Unexpected )" });
    expect(analyze.mock.calls).toEqual([
      [`${parts[0]}\n`, "sqlserver"],
      [parts[2], "sqlserver"],
    ]);
  });

  it("checks fragments of the same statement together, including a selection starting mid-line", async () => {
    const sql = "before SELECT N'x'\r\nunselected\r\nprefix , )";
    analyze.mockResolvedValue({ parserError: "Unexpected ) at Line: 2, Column: 3", syntax: [] });
    const result = await parseSqlServerEditor(
      sql,
      [
        { from: 7, to: sql.indexOf("\r") },
        { from: sql.indexOf(","), to: sql.length },
      ],
      current,
    );
    expect(analyze).toHaveBeenCalledExactlyOnceWith("SELECT N'x'\n, )", "sqlserver");
    expect(result).toEqual({ kind: "unverified", message: "Unexpected )", offset: sql.length - 1 });
  });

  it("maps a diagnostic inside a raw CRLF batch, including non-BMP text", async () => {
    const sql = "SELECT 1\r\nGO\r\n-- x\r\nSELECT N'\u{1f600}', )";
    analyze.mockResolvedValueOnce(clean).mockResolvedValueOnce({ parserError: "Unexpected ) at Line: 2, Column: 14", syntax: [] });
    expect(await parseSqlServerEditor(sql, [], current)).toEqual({ kind: "unverified", message: "Unexpected )", offset: sql.indexOf(")") });
  });

  it("preserves the first issue while checking later batches", async () => {
    analyze.mockResolvedValueOnce({ syntax: [], parserError: "Unsupported DBCC statement" });
    expect(await parseSqlServerEditor("DBCC CHECKDB\nGO\nSELECT 1", [], current)).toMatchObject({ kind: "unverified", message: "Unsupported DBCC statement" });
    expect(analyze).toHaveBeenCalledTimes(2);
  });

  it("reports an unavailable analyzer or an incomplete reply as unverified", async () => {
    analyze.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ syntax: [] });
    expect(await parseSqlServerEditor("SELECT 1", [], current)).toEqual({ kind: "unverified", message: "offline" });
    expect(await parseSqlServerEditor("SELECT 1", [], current)).toMatchObject({ kind: "unverified" });
  });

  it("skips whitespace and GO-only input, including a whitespace-only selection", async () => {
    expect(await parseSqlServerEditor(" \r\nGO 8\r\n", [], current)).toEqual({ kind: "empty" });
    expect(await parseSqlServerEditor("SELECT 1  ", [{ from: 8, to: 10 }], current)).toEqual({ kind: "empty" });
    expect(analyze).not.toHaveBeenCalled();
  });

  it("stops before sending any later batch once the snapshot expires", async () => {
    let active = true;
    analyze.mockImplementationOnce(async () => {
      active = false;
      return clean;
    });
    expect(await parseSqlServerEditor("SELECT 1\nGO\nSELECT 2", [], () => active)).toBeUndefined();
    expect(analyze).toHaveBeenCalledOnce();
  });
});
