import { describe, expect, it } from "vitest";
import type { QueryResult } from "@/types/database";
import {
  buildSqlServerDatabaseFileGrowthChange,
  buildSqlServerDatabaseOptionChanges,
  parseSqlServerDatabaseFiles,
  parseSqlServerDatabaseOptions,
  readSqlServerIntegrityResult,
  sqlServerIntegrityCheckSql,
  sqlServerDatabaseFilesSql,
  sqlServerDatabaseOptionsSql,
  type SqlServerDatabaseOptions,
} from "@/lib/database/sqlServerDatabaseProperties";

const optionColumns = ["name", "state_desc", "recovery_model_desc", "compatibility_level", "collation_name", "is_read_only", "is_auto_close_on", "is_auto_shrink_on", "page_verify_option_desc"];
const fileColumns = ["file_id", "name", "type_desc", "physical_name", "size", "max_size", "growth", "is_percent_growth", "is_read_only", "database_name"];

function result(columns: string[], rows: QueryResult["rows"]): QueryResult {
  return { columns, rows, affected_rows: 0, execution_time_ms: 0 };
}

const CURRENT: SqlServerDatabaseOptions = {
  name: "ERP",
  stateDesc: "ONLINE",
  recoveryModel: "FULL",
  compatibilityLevel: 150,
  collation: "Chinese_PRC_CI_AS",
  readOnly: false,
  autoClose: false,
  autoShrink: false,
  pageVerify: "CHECKSUM",
};

describe("SQL Server database integrity check", () => {
  const marker = result(["checked_database", "check_error"], [["ERP", 0]]);
  const empty = result([], []);
  const backendError: NonNullable<QueryResult["error"]> = { version: 1, code: "DBX-2000", messageKey: "backendErrors.unknown", messageParams: {}, source: "backend", operationOutcome: "unknown", detail: "Permission denied" };
  const read = (results: QueryResult[]) => readSqlServerIntegrityResult(results, "ERP", (error) => (error as typeof backendError).detail!);

  it("quotes the complete catalog name as one identifier", () => {
    expect(sqlServerIntegrityCheckSql("财务] '23; ERP")).toBe("DBCC CHECKDB ([财务]] '23; ERP]) WITH NO_INFOMSGS, ALL_ERRORMSGS;\nSELECT DB_NAME() AS checked_database, @@ERROR AS check_error;");
  });

  it("accepts a quiet batch only with a successful target confirmation", () => {
    expect(read([marker])).toEqual({ status: "clean", output: "" });
    expect(read([empty, { ...marker, rows: [["ERP", "0"]] }])).toEqual({ status: "clean", output: "" });
  });

  it.each([
    ["no result sets", []],
    ["empty command response", [empty]],
    ["wrong database", [{ ...marker, rows: [["Elsewhere", 0]] }]],
    ["missing status column", [result(["checked_database"], [["ERP"]])]],
    ["nonzero error code", [{ ...marker, rows: [["ERP", 8966]] }]],
    ["missing error code", [{ ...marker, rows: [["ERP", null]] }]],
    ["partial diagnostics", [{ ...empty, truncated: true }, marker]],
    ["more rows", [{ ...marker, has_more: true }]],
    ["an incomplete page", [{ ...marker, page_has_more: true }]],
    ["execution error", [{ ...empty, execution_error: true }, marker]],
    ["structured error", [{ ...marker, error: backendError }]],
    ["empty server message", [{ ...empty, server_message: true }, marker]],
  ] satisfies [string, QueryResult[]][])("refuses to confirm a check with %s", (_, results) => {
    expect(read(results).status).toBe("incomplete");
  });

  it("keeps diagnostic rows, server messages and structured errors from a partial result", () => {
    const rows = result(["Level", "MessageText"], [[16, "Allocation error"]]);
    const message = { ...result(["Message"], [["Consistency error"]]), server_message: true as const };
    expect(read([rows, message, marker])).toEqual({ status: "review", output: "Level\tMessageText\n16\tAllocation error\nINFO Consistency error" });
    const partial = read([rows, message, { ...empty, error: backendError, execution_error: true }]);
    expect(partial.status).toBe("incomplete");
    expect(partial.output).toContain("Allocation error");
    expect(partial.output).toContain("Consistency error");
    expect(partial.output).toContain("Permission denied");
  });
});

describe("SQL Server database options", () => {
  const row = ["ERP", "ONLINE", "Full", 150, "Chinese_PRC_CI_AS", 0, 1, 0, "CheckSum"];
  const options = result(optionColumns, [row]);

  it("filters sys.databases by the escaped Unicode database name", () => {
    expect(sqlServerDatabaseOptionsSql("财务'报表")).toMatch(/\bWHERE\s+d\.name\s*=\s*N'财务''报表'/i);
  });

  it("parses the single row returned by sys.databases", () => {
    expect(parseSqlServerDatabaseOptions(options, "ERP")).toEqual({
      name: "ERP",
      stateDesc: "ONLINE",
      recoveryModel: "FULL",
      compatibilityLevel: 150,
      collation: "Chinese_PRC_CI_AS",
      readOnly: false,
      autoClose: true,
      autoShrink: false,
      pageVerify: "CHECKSUM",
    });
    expect(parseSqlServerDatabaseOptions(result(optionColumns, [["temp", "ONLINE", "SIMPLE", 160, null, 0, 0, 0, null]]), "temp")?.collation).toBeNull();
    expect(parseSqlServerDatabaseOptions(result(optionColumns, []), "ERP")).toBeNull();
    expect(parseSqlServerDatabaseOptions(null, "ERP")).toBeNull();
  });

  it.each([
    ["a different database", result(optionColumns, [["Foreign", ...row.slice(1)]])],
    ["multiple option rows", result(optionColumns, [row, row])],
    ["a missing option column", { ...options, columns: optionColumns.map((col) => (col === "collation_name" ? "name" : col)) }],
    ["a short option row", result(optionColumns, [row.slice(0, -1)])],
    ["a missing read-only bit", result(optionColumns, [row.map((value, i) => (optionColumns[i] === "is_read_only" ? null : value))])],
    ["an invalid read-only bit", result(optionColumns, [row.map((value, i) => (optionColumns[i] === "is_read_only" ? 2 : value))])],
  ] as const)("rejects %s", (_, invalid) => {
    expect(parseSqlServerDatabaseOptions(invalid, "ERP")).toBeNull();
  });

  it.each(["truncated", "has_more", "execution_error"] as const)("rejects an option result marked %s even with a complete row", (flag) => {
    expect(parseSqlServerDatabaseOptions({ ...options, [flag]: true }, "ERP")).toBeNull();
  });

  it("only emits statements for real changes", () => {
    expect(buildSqlServerDatabaseOptionChanges(CURRENT, {})).toEqual([]);
    expect(buildSqlServerDatabaseOptionChanges(CURRENT, { recoveryModel: "SIMPLE", compatibilityLevel: 150, autoClose: false })).toEqual(["ALTER DATABASE [ERP] SET RECOVERY SIMPLE;"]);
  });

  it("covers every editable option and quotes the database identifier", () => {
    expect(buildSqlServerDatabaseOptionChanges({ ...CURRENT, name: "ERP]Dev" }, { compatibilityLevel: 160, autoClose: true, autoShrink: true, pageVerify: "NONE" })).toEqual([
      "ALTER DATABASE [ERP]]Dev] SET COMPATIBILITY_LEVEL = 160;",
      "ALTER DATABASE [ERP]]Dev] SET AUTO_CLOSE ON;",
      "ALTER DATABASE [ERP]]Dev] SET AUTO_SHRINK ON;",
      "ALTER DATABASE [ERP]]Dev] SET PAGE_VERIFY NONE;",
    ]);
  });

  it("rejects unsupported values and read-only databases", () => {
    expect(buildSqlServerDatabaseOptionChanges(CURRENT, { recoveryModel: "MAGIC", compatibilityLevel: 42, pageVerify: "PARANOID" })).toEqual([]);
    expect(buildSqlServerDatabaseOptionChanges({ ...CURRENT, readOnly: true }, { autoClose: true })).toEqual([]);
  });

  it("rejects a fractional compatibility level", () => {
    expect(buildSqlServerDatabaseOptionChanges(CURRENT, { compatibilityLevel: 160.5 })).toEqual([]);
  });
});

describe("SQL Server database files", () => {
  const fixed = { name: "ERP'data", isReadOnly: false, growthMb: 64, growthPercent: null };
  const percent = { ...fixed, growthMb: null, growthPercent: 10 };
  const dataRow = [1, "ERP", "ROWS", "D:\\data\\ERP.mdf", 131072, -1, 8192, 0, 0, "ERP"];
  const logRow = [2, "ERP_log", "LOG", "L:\\log\\ERP.ldf", 65536, 268435456, 10, 1, 0, "ERP"];
  const catalog = result(fileColumns, [dataRow, logRow]);

  it("filters sys.master_files by the ID of the escaped Unicode database name", () => {
    expect(sqlServerDatabaseFilesSql("财务'报表")).toMatch(/\bWHERE\s+mf\.database_id\s*=\s*DB_ID\s*\(\s*N'财务''报表'\s*\)/i);
  });

  it("returns the owning database as the last column and orders files by file_id", () => {
    const sql = sqlServerDatabaseFilesSql("ERP");
    expect(sql).toMatch(/\bDB_NAME\s*\(\s*mf\.database_id\s*\)\s+(?:AS\s+)?database_name\s+FROM\b/i);
    expect(sql).toMatch(/\bORDER\s+BY\s+(?:mf\.)?file_id\b/i);
  });

  it("reads file sizes and growth in their native catalog units", () => {
    expect(sqlServerDatabaseFilesSql("ERP")).toMatch(/mf\.size\s*,\s*mf\.max_size\s*,/i);
    const files = parseSqlServerDatabaseFiles(catalog, "ERP");
    expect(files).toMatchObject([
      { fileId: 1, name: "ERP", typeDesc: "ROWS", physicalName: "D:\\data\\ERP.mdf", sizeMb: 1024, maxSizeMb: null, growthMb: 64, growthPercent: null, isReadOnly: false },
      { fileId: 2, name: "ERP_log", typeDesc: "LOG", physicalName: "L:\\log\\ERP.ldf", sizeMb: 512, maxSizeMb: 2097152, growthMb: null, growthPercent: 10, isReadOnly: false },
    ]);
  });

  it.each([
    ["no files", result(fileColumns, [])],
    ["a foreign file after a matching file", result(fileColumns, [dataRow, [...logRow.slice(0, -1), "Foreign"]])],
    ["a missing file column", { ...catalog, columns: fileColumns.map((col) => (col === "physical_name" ? "name" : col)) }],
    ["a short second file row", result(fileColumns, [dataRow, logRow.slice(0, -1)])],
    ["a missing file read-only bit", result(fileColumns, [dataRow, logRow.map((value, i) => (fileColumns[i] === "is_read_only" ? null : value))])],
    ["an invalid file read-only bit", result(fileColumns, [dataRow, logRow.map((value, i) => (fileColumns[i] === "is_read_only" ? 2 : value))])],
  ] as const)("rejects the whole file catalog for %s", (_, invalid) => {
    expect(parseSqlServerDatabaseFiles(invalid, "ERP")).toBeNull();
  });

  it.each(["truncated", "has_more", "execution_error"] as const)("rejects a file result marked %s even with complete rows", (flag) => {
    expect(parseSqlServerDatabaseFiles({ ...catalog, [flag]: true }, "ERP")).toBeNull();
  });

  it("preserves a sub-MB increment and disabled growth without writing either back", () => {
    const files = parseSqlServerDatabaseFiles(
      result(fileColumns, [
        [1, "small", "ROWS", "small.mdf", 16, -1, 8, 0, 0, "ERP"],
        [2, "fixed", "ROWS", "fixed.ndf", 32, 32, 0, 0, 0, "ERP"],
      ]),
      "ERP",
    );
    expect(files?.map((file) => file.growthMb)).toEqual([0.0625, 0]);
    for (const file of files ?? []) expect(buildSqlServerDatabaseFileGrowthChange("ERP", file, { growthMb: file.growthMb })).toBeNull();
  });

  it("does not write unchanged growth, but compares the unit as well as the value", () => {
    expect(buildSqlServerDatabaseFileGrowthChange("ERP", fixed, { growthMb: 64 })).toBeNull();
    expect(buildSqlServerDatabaseFileGrowthChange("ERP", percent, { growthPercent: 10 })).toBeNull();
    expect(buildSqlServerDatabaseFileGrowthChange("ERP", percent, { growthMb: 10 })).toContain("FILEGROWTH = 10MB");
    expect(buildSqlServerDatabaseFileGrowthChange("ERP", fixed, { growthPercent: 64 })).toContain("FILEGROWTH = 64%");
  });

  it("writes changed file growth exactly and quotes logical file names", () => {
    expect(buildSqlServerDatabaseFileGrowthChange("ERP", fixed, { growthMb: 128 })).toBe("ALTER DATABASE [ERP] MODIFY FILE (NAME = N'ERP''data', FILEGROWTH = 128MB);");
    expect(buildSqlServerDatabaseFileGrowthChange("ERP", fixed, { growthMb: 0.125 })).toContain("FILEGROWTH = 128KB");
    expect(buildSqlServerDatabaseFileGrowthChange("ERP", percent, { growthPercent: 12 })).toContain("FILEGROWTH = 12%");
  });

  it("does not silently truncate invalid increments or write a read-only file", () => {
    for (const growthMb of [0, -1, 0.001, NaN, Infinity]) expect(buildSqlServerDatabaseFileGrowthChange("ERP", fixed, { growthMb })).toBeNull();
    for (const growthPercent of [0, 12.5, 101]) expect(buildSqlServerDatabaseFileGrowthChange("ERP", percent, { growthPercent })).toBeNull();
    expect(buildSqlServerDatabaseFileGrowthChange("ERP", { ...fixed, isReadOnly: true }, { growthMb: 128 })).toBeNull();
  });
});
