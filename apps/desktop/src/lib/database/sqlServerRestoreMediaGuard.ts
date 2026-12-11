import { backupContentsSql, isRestoreFilePath, restoreHeaderSql, type BackupMediaIdentity, type RestoreBackupSet } from "./sqlServerMaintenanceSql";

export const restoreMediaChangedMarker = "DBX_RESTORE_MEDIA_CHANGED";

type MediaShape = { label: readonly string[]; header: readonly string[]; row: readonly unknown[] };
const guid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const zeroGuid = "00000000-0000-0000-0000-000000000000";
const fieldTypes = new Map<string, string>();
for (const name of ["mediasetid", "mediafamilyid", "backupsetguid", "familyguid", "firstrecoveryforkid", "recoveryforkid", "differentialbaseguid"]) fieldTypes.set(name, "uniqueidentifier");
for (const name of ["firstlsn", "lastlsn", "checkpointlsn", "differentialbaselsn", "backupsize"]) fieldTypes.set(name, "numeric(25,0)");
for (const name of ["position", "backuptype", "familycount", "familysequencenumber", "flags"]) fieldTypes.set(name, "int");
for (const name of ["isdamaged", "issnapshot", "hasincompletemetadata", "hasbulkloggeddata", "iscopyonly"]) fieldTypes.set(name, "bit");
for (const name of ["backupstartdate", "backupfinishdate", "lastvalidrestoretime"]) fieldTypes.set(name, "datetime");
for (const name of ["databasename", "recoverymodel", "timezone"]) fieldTypes.set(name, "nvarchar(128)");

function fail(): never {
  throw new Error(restoreMediaChangedMarker);
}

function text(value: string): string {
  if (value.includes("\0")) fail();
  return `N'${value.replaceAll("'", "''")}'`;
}

function layout(names: readonly string[], required: string[]) {
  const columns = names.map((name) => name.toLowerCase());
  if (columns.length > 1024 || new Set(columns).size !== columns.length || required.some((name) => !columns.includes(name))) fail();
  // RESTORE's result layout varies by server version. Only ordinals become SQL identifiers.
  return { columns, declaration: columns.map((name, i) => `c${i} ${fieldTypes.get(name) ?? "sql_variant"}`).join(", ") };
}

function matches(name: string, index: number, value: unknown): string {
  const column = `c${index}`;
  if (value === null) return `${column} IS NULL`;
  const type = fieldTypes.get(name);
  const raw = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;
  if (type === "bit") {
    if (raw === true || raw === "1") return `${column} = 1`;
    if (raw === false || raw === "0") return `${column} = 0`;
    fail();
  }
  if (typeof raw !== "string") fail();
  if (type === "uniqueidentifier" && guid.test(raw)) return `${column} = '${raw.toLowerCase()}'`;
  if ((type === "int" || type === "numeric(25,0)") && /^\d{1,25}$/.test(raw)) return `${column} = ${raw}`;
  if (type === "datetime" && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?$/.test(raw)) return `${column} = CONVERT(datetime, '${raw.replace(" ", "T")}', 126)`;
  if (type === "nvarchar(128)" && raw.length <= 128) return `CONVERT(varbinary(256), ${column}) = CONVERT(varbinary(256), ${text(raw)})`;
  return fail();
}

export function guardRestoreMediaSql(statement: string, set: RestoreBackupSet, media: BackupMediaIdentity, shape: MediaShape): string {
  const path = set.sourcePath;
  if (!path || !isRestoreFilePath(path) || !Number.isSafeInteger(set.position) || set.position < 1 || !set.identity?.startsWith("guid:")) fail();
  if (![media.setId, media.familyId, set.identity.slice(5)].every((id) => guid.test(id) && id.toLowerCase() !== zeroGuid)) fail();
  const label = layout(shape.label, ["mediasetid", "mediafamilyid"]);
  const header = layout(shape.header, ["position", "backuptype", "databasename", "backupsetguid"]);
  const position = header.columns.indexOf("position");
  const identity = shape.row[header.columns.indexOf("backupsetguid")];
  if (shape.row.length !== header.columns.length || Number(shape.row[position]) !== set.position || typeof identity !== "string" || `guid:${identity.toLowerCase()}` !== set.identity) fail();
  const expectedLabel = new Map<string, string | number>([
    ["mediasetid", media.setId],
    ["mediafamilyid", media.familyId],
    ["familycount", 1],
    ["familysequencenumber", 1],
  ]);
  const labelChecks = label.columns.flatMap((name, index) => (expectedLabel.has(name) ? [matches(name, index, expectedLabel.get(name))] : []));
  const headerChecks = header.columns.flatMap((name, index) => (fieldTypes.has(name) ? [matches(name, index, shape.row[index])] : []));
  return `DECLARE @dbx_label TABLE (${label.declaration});
DECLARE @dbx_header TABLE (${header.declaration});
BEGIN TRY
  INSERT INTO @dbx_label EXEC (${text(backupContentsSql([{ kind: "disk", path }], true))});
  INSERT INTO @dbx_header EXEC (${text(restoreHeaderSql(path))});
  IF (SELECT COUNT_BIG(*) FROM @dbx_label) <> 1
    OR NOT EXISTS (SELECT 1 FROM @dbx_label WHERE ${labelChecks.join(" AND ")})
    OR (SELECT COUNT_BIG(*) FROM @dbx_header WHERE c${position} = ${set.position}) <> 1
    OR NOT EXISTS (SELECT 1 FROM @dbx_header WHERE ${headerChecks.join(" AND ")})
    RAISERROR(N'${restoreMediaChangedMarker}', 16, 1);
END TRY
BEGIN CATCH
  RAISERROR(N'${restoreMediaChangedMarker}', 16, 1);
  RETURN;
END CATCH;
${statement}`;
}
