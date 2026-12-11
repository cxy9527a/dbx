import { describe, expect, it, vi } from "vitest";
import { expandSqlcmdScript } from "@/lib/sql/sqlcmdPreview";

function scriptFiles(files: Record<string, string> = {}) {
  const readInclude = vi.fn(async (path: string) => {
    if (!Object.hasOwn(files, path)) throw new Error("File unavailable");
    return files[path];
  });
  return { source: "entry.sql", sourceRelativePath: "entry.sql", readInclude };
}

describe("SQLCMD preview", () => {
  it("expands case-insensitive script variables verbatim, including quotes, spaces, Unicode and empty values", async () => {
    const sql = '\uFEFF:SeTvAr 城市 "São ""Paulo"""\r\n:setvar Empty ""\r\nSELECT N\'$(城市)$(EMPTY)\';\r\n  GO 3 -- repeat\r\n';
    await expect(expandSqlcmdScript(sql, scriptFiles())).resolves.toBe("SELECT N'São \"Paulo\"';\r\n  GO 3 -- repeat\r\n");
  });

  it("shares declarations across files, resolves all paths from one base and re-expands repeated files with current values", async () => {
    const opts = scriptFiles({ "sub/load.sql": ':setvar next "共享 文件.sql"\r\n:r "$(NEXT)"', "共享 文件.sql": "SELECT $(n);\r\nGO 2" });
    const sql = ':setvar N 1\r\n:r sub\\load.sql\r\n:setvar n 2\r\n:R "$(next)"\r\nSELECT 3;';
    await expect(expandSqlcmdScript(sql, opts)).resolves.toBe("SELECT 1;\r\nGO 2\r\nSELECT 2;\r\nGO 2\r\nSELECT 3;");
    expect(opts.readInclude.mock.calls).toEqual([["sub/load.sql"], ["共享 文件.sql"]]);
  });

  it("reports the actual file and line after unsetting a variable and never falls back to an environment value", async () => {
    const opts = scriptFiles({ "child.sql": ":setvar pAtH\r\nSELECT 1;\r\nSELECT '$(PATH)';" });
    await expect(expandSqlcmdScript(":setvar PATH local\n:r child.sql", opts)).rejects.toThrow("entry.sql:2: child.sql:3: Unknown SQLCMD variable $(PATH)");
  });

  it("leaves directive-like text inside quoted SQL, identifiers and nested comments alone across file boundaries", async () => {
    const opts = scriptFiles({ "begin.sql": "SELECT N'line one" });
    const sql = ":r begin.sql\n:r literal.sql\nline three';\n/* /* nested */\n:out comment.txt\n*/\nSELECT [one]]\n:connect\ntwo];\n-- !! text\n@set x = 1;\nSELECT @x;";
    await expect(expandSqlcmdScript(sql, opts)).resolves.toBe(sql.replace(":r begin.sql", "SELECT N'line one"));
    expect(opts.readInclude).toHaveBeenCalledTimes(1);
  });

  it("detects a cycle on the active chain, including aliases of the entry script", async () => {
    const opts = scriptFiles({ "sub/one.sql": ":r two.sql", "two.sql": ":r ./sub/../sub/ONE.sql" });
    await expect(expandSqlcmdScript(":r sub/one.sql", { ...opts, caseInsensitivePaths: true })).rejects.toThrow("two.sql:1: Circular SQLCMD include: sub/ONE.sql");
    await expect(expandSqlcmdScript(":r ./entry.sql", opts)).rejects.toThrow("entry.sql:1: Circular SQLCMD include");
    expect(opts.readInclude).toHaveBeenCalledTimes(2);
  });

  it.each([":connect elsewhere", ":out file", ":!! example", "!! example", ":unknown", "EXIT(SELECT 1)", "QUIT", "RESET", "ED"])("rejects %s after a complete batch", async (directive) => {
    await expect(expandSqlcmdScript(`SELECT 1\nGO\n${directive}`, scriptFiles())).rejects.toThrow("entry.sql:3: Unsupported SQLCMD directive");
  });

  it.each(["../outside.sql", "/absolute.sql", "C:\\file.sql", "\\\\server\\share\\file.sql", "https://example.invalid/test.sql", "file.sql:stream"])("rejects %s before requesting any file", async (path) => {
    const opts = scriptFiles();
    await expect(expandSqlcmdScript(`:r "${path}"`, opts)).rejects.toThrow("entry.sql:1:");
    expect(opts.readInclude).not.toHaveBeenCalled();
  });

  it.each([":setvar", ":setvar $(other) x", ":setvar name two words", ':setvar name "unclosed', ":r", ':r "a.sql" unexpected', "SELECT $(missing"])("rejects malformed input %s", async (sql) => {
    await expect(expandSqlcmdScript(sql, scriptFiles())).rejects.toThrow("entry.sql:1:");
  });

  it("reports a missing nested file and bounds repeated expansion", async () => {
    await expect(expandSqlcmdScript(":r a.sql", scriptFiles({ "a.sql": "GO\n:r missing.sql" }))).rejects.toThrow("a.sql:2: Cannot include missing.sql");
    await expect(expandSqlcmdScript(":setvar x 123456789\nSELECT '$(x)$(x)$(x)';", { ...scriptFiles(), maxChars: 30 })).rejects.toThrow("entry.sql:2: SQLCMD preview exceeds");
  });
});
