import type { QueryResult } from "@/types/database";
import { quoteTableIdentifier } from "@/lib/table/tableSelectSql";
import { queryResultMessages } from "@/lib/query/queryResultMessages";

/** Editable SQL Server database options surfaced by SSMS "Database Properties → Options". */
export interface SqlServerDatabaseOptions {
  name: string;
  stateDesc: string;
  recoveryModel: string;
  compatibilityLevel: number;
  collation: string | null;
  readOnly: boolean;
  autoClose: boolean;
  autoShrink: boolean;
  pageVerify: string | null;
}

export interface SqlServerDatabaseFile {
  fileId: number;
  name: string;
  typeDesc: string;
  physicalName: string;
  sizeMb: number;
  maxSizeMb: number | null;
  growthMb: number | null;
  growthPercent: number | null;
  isReadOnly: boolean;
}

export const SQLSERVER_RECOVERY_MODELS = ["FULL", "BULK_LOGGED", "SIMPLE"] as const;
export const SQLSERVER_PAGE_VERIFY_OPTIONS = ["CHECKSUM", "TORN_PAGE_DETECTION", "NONE"] as const;
export const SQLSERVER_MIN_COMPATIBILITY_LEVEL = 80;
export const SQLSERVER_MAX_COMPATIBILITY_LEVEL = 170;

export function isSqlServerCompatibilityLevel(level: number): boolean {
  return Number.isInteger(level) && level >= SQLSERVER_MIN_COMPATIBILITY_LEVEL && level <= SQLSERVER_MAX_COMPATIBILITY_LEVEL && level % 10 === 0;
}

const OPTION_COLUMNS = ["name", "state_desc", "recovery_model_desc", "compatibility_level", "collation_name", "is_read_only", "is_auto_close_on", "is_auto_shrink_on", "page_verify_option_desc"];
const FILE_COLUMNS = ["file_id", "name", "type_desc", "physical_name", "size", "max_size", "growth", "is_percent_growth", "is_read_only"];
const FILE_RESULT_COLUMNS = [...FILE_COLUMNS, "database_name"];
const FILE_PAGES_PER_MB = 1024 / 8;

function stringLiteral(value: string): string {
  return `N'${value.replace(/'/g, "''")}'`;
}

export function sqlServerDatabaseOptionsSql(database: string): string {
  return [`SELECT ${OPTION_COLUMNS.map((column) => `d.${column}`).join(", ")}`, "FROM sys.databases AS d", `WHERE d.name = ${stringLiteral(database)};`].join("\n");
}

export function sqlServerDatabaseFilesSql(database: string): string {
  return [`SELECT ${FILE_COLUMNS.map((column) => `mf.${column}`).join(", ")}, DB_NAME(mf.database_id) AS database_name`, "FROM sys.master_files AS mf", `WHERE mf.database_id = DB_ID(${stringLiteral(database)})`, "ORDER BY mf.file_id;"].join("\n");
}

export function sqlServerIntegrityCheckSql(database: string): string {
  return [`DBCC CHECKDB (${quoteTableIdentifier("sqlserver", database)}) WITH NO_INFOMSGS, ALL_ERRORMSGS;`, "SELECT DB_NAME() AS checked_database, @@ERROR AS check_error;"].join("\n");
}

export interface SqlServerIntegrityResult {
  status: "clean" | "review" | "incomplete";
  output: string;
}

export function readSqlServerIntegrityResult(results: QueryResult[], database: string, describeError: (error: unknown) => string): SqlServerIntegrityResult {
  if (!Array.isArray(results)) return { status: "incomplete", output: "" };
  // A quiet or interrupted DBCC can produce no rows. Only the trailing SELECT confirms the batch reached its end in this database.
  const last = results[results.length - 1];
  const row = last?.rows?.[0];
  const confirmed = !last?.server_message && last?.columns?.length === 2 && last.columns[0] === "checked_database" && last.columns[1] === "check_error" && last.rows?.length === 1 && row?.length === 2 && row[0] === database && (row[1] === 0 || row[1] === "0");
  let incomplete = !confirmed;
  const output: string[] = [];
  for (const result of results) {
    if (result?.error) output.push(describeError(result.error));
    if (!Array.isArray(result?.columns) || !Array.isArray(result.rows)) {
      incomplete = true;
      continue;
    }
    if (result.execution_error || result.error || result.truncated || result.has_more || result.page_has_more || result.large_value_cells?.length || result.affected_rows !== 0) {
      incomplete = true;
    }
    const messages = queryResultMessages(result);
    if (result.server_message && !messages.length) incomplete = true;
    for (const message of messages) {
      output.push([message.severity, message.code, message.message, message.detail, message.hint].filter(Boolean).join(" "));
    }
    if ((result === last && confirmed) || result.server_message) continue;
    if (result.columns.length || result.rows.length) {
      output.push(result.columns.join("\t"));
      for (const cells of result.rows) output.push(cells.map((cell) => cell ?? "NULL").join("\t"));
    }
  }
  return { status: incomplete ? "incomplete" : output.length ? "review" : "clean", output: output.join("\n") };
}

function completeCatalog(result: QueryResult | null | undefined, columns: string[]): result is QueryResult {
  return (
    !!result &&
    !result.execution_error &&
    !result.error &&
    !result.truncated &&
    !result.has_more &&
    result.columns?.length === columns.length &&
    columns.every((name, index) => result.columns[index]?.toLowerCase() === name) &&
    Array.isArray(result.rows) &&
    result.rows.length > 0 &&
    result.rows.every((row) => row.length === columns.length)
  );
}

function catalogBit(value: unknown): boolean | null {
  if (value === true || value === 1 || value === "1" || value === "true") return true;
  if (value === false || value === 0 || value === "0" || value === "false") return false;
  return null;
}

function catalogInteger(value: unknown): number | null {
  if (typeof value !== "number" && !(typeof value === "string" && /^-?\d+$/.test(value))) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : null;
}

export function parseSqlServerDatabaseOptions(result: QueryResult | null | undefined, database: string): SqlServerDatabaseOptions | null {
  if (!completeCatalog(result, OPTION_COLUMNS) || result.rows.length !== 1) return null;
  const [name, state, recovery, level, collation, readOnlyFlag, autoCloseFlag, autoShrinkFlag, pageVerify] = result.rows[0];
  const compatibilityLevel = catalogInteger(level);
  const readOnly = catalogBit(readOnlyFlag);
  const autoClose = catalogBit(autoCloseFlag);
  const autoShrink = catalogBit(autoShrinkFlag);
  if (name !== database || !database || compatibilityLevel === null || readOnly === null || autoClose === null || autoShrink === null) return null;
  return {
    name,
    stateDesc: String(state ?? ""),
    recoveryModel: String(recovery ?? "").toUpperCase(),
    compatibilityLevel,
    collation: collation == null ? null : String(collation),
    readOnly,
    autoClose,
    autoShrink,
    pageVerify: pageVerify == null ? null : String(pageVerify).toUpperCase(),
  };
}

export function parseSqlServerDatabaseFiles(result: QueryResult | null | undefined, database: string): SqlServerDatabaseFile[] | null {
  if (!completeCatalog(result, FILE_RESULT_COLUMNS)) return null;
  const files: SqlServerDatabaseFile[] = [];
  const ids = new Set<number>();
  for (const row of result.rows) {
    const [id, name, type, path, size, maxSize, growth, percentFlag, readOnlyFlag, databaseName] = row;
    const fileId = catalogInteger(id);
    const pages = catalogInteger(size);
    const maxPages = catalogInteger(maxSize);
    const increment = catalogInteger(growth);
    const percent = catalogBit(percentFlag);
    const isReadOnly = catalogBit(readOnlyFlag);
    if (databaseName !== database || !database || fileId === null || fileId <= 0 || ids.has(fileId) || typeof name !== "string" || !name || pages === null || pages < 0 || maxPages === null || maxPages < -1 || increment === null || increment < 0 || percent === null || isReadOnly === null)
      return null;
    ids.add(fileId);
    files.push({
      fileId,
      name,
      typeDesc: String(type ?? "").toUpperCase(),
      physicalName: String(path ?? ""),
      sizeMb: pages / FILE_PAGES_PER_MB,
      maxSizeMb: maxPages === -1 ? null : maxPages / FILE_PAGES_PER_MB,
      growthMb: percent ? null : increment / FILE_PAGES_PER_MB,
      growthPercent: percent ? increment : null,
      isReadOnly,
    });
  }
  return files;
}

/**
 * Emit only the ALTER DATABASE statements that actually change an option.
 * SSMS applies these one by one; recovery-model and compatibility changes are
 * the two that affect log/binding behavior, so callers show them verbatim.
 */
export function buildSqlServerDatabaseOptionChanges(current: SqlServerDatabaseOptions, next: Partial<Pick<SqlServerDatabaseOptions, "recoveryModel" | "compatibilityLevel" | "autoClose" | "autoShrink" | "pageVerify">>): string[] {
  if (current.readOnly) return [];
  const database = quoteTableIdentifier("sqlserver", current.name);
  const statements: string[] = [];
  if (next.recoveryModel) {
    const model = next.recoveryModel.toUpperCase();
    if ((SQLSERVER_RECOVERY_MODELS as readonly string[]).includes(model) && model !== current.recoveryModel) {
      statements.push(`ALTER DATABASE ${database} SET RECOVERY ${model};`);
    }
  }
  if (next.compatibilityLevel !== undefined) {
    const level = next.compatibilityLevel;
    if (isSqlServerCompatibilityLevel(level) && level !== current.compatibilityLevel) {
      statements.push(`ALTER DATABASE ${database} SET COMPATIBILITY_LEVEL = ${level};`);
    }
  }
  if (next.autoClose !== undefined && next.autoClose !== current.autoClose) {
    statements.push(`ALTER DATABASE ${database} SET AUTO_CLOSE ${next.autoClose ? "ON" : "OFF"};`);
  }
  if (next.autoShrink !== undefined && next.autoShrink !== current.autoShrink) {
    statements.push(`ALTER DATABASE ${database} SET AUTO_SHRINK ${next.autoShrink ? "ON" : "OFF"};`);
  }
  if (next.pageVerify) {
    const option = next.pageVerify.toUpperCase();
    if ((SQLSERVER_PAGE_VERIFY_OPTIONS as readonly string[]).includes(option) && option !== current.pageVerify) {
      statements.push(`ALTER DATABASE ${database} SET PAGE_VERIFY ${option};`);
    }
  }
  return statements;
}

export function buildSqlServerDatabaseFileGrowthChange(databaseName: string, file: Pick<SqlServerDatabaseFile, "name" | "isReadOnly" | "growthMb" | "growthPercent">, growth: { growthMb?: number | null; growthPercent?: number | null }): string | null {
  if (file.isReadOnly) return null;
  const { growthMb, growthPercent } = growth;
  let growthClause: string;
  if (growthPercent != null) {
    if (growthPercent === file.growthPercent || !Number.isInteger(growthPercent) || growthPercent < 1 || growthPercent > 100) return null;
    growthClause = `${growthPercent}%`;
  } else {
    if (growthMb == null || growthMb === file.growthMb) return null;
    const kb = growthMb * 1024;
    if (!Number.isSafeInteger(kb) || kb <= 0 || kb % 64 !== 0) return null;
    growthClause = Number.isInteger(growthMb) ? `${growthMb}MB` : `${kb}KB`;
  }
  const database = quoteTableIdentifier("sqlserver", databaseName);
  return `ALTER DATABASE ${database} MODIFY FILE (NAME = ${stringLiteral(file.name)}, FILEGROWTH = ${growthClause});`;
}
