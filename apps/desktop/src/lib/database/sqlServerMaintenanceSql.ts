import type { QueryResult } from "@/types/database";
import { quoteSqlServerIdentifier } from "./sqlServerLinkedServers";

export type SqlServerMaintenanceSource = { connectionId: string } & ({ mode: "backup"; database: string } | { mode: "restore" | "attach" });
export type SqlServerBackupKind = "full" | "differential" | "log";

type ResultRows = Pick<QueryResult, "columns" | "rows"> & Partial<Pick<QueryResult, "truncated" | "has_more" | "execution_error">>;
interface RestoreMove {
  logicalName: string;
  physicalName: string;
}
type RestoreFile = RestoreMove & { type: "D" | "F" | "S" | "L"; id?: string };
export interface AttachFile {
  id: number;
  kind: "primary" | "data" | "log";
  originalPath: string;
}
export interface RestoreBackupSet {
  sourcePath?: string;
  lastValidRestoreTime?: string;
  hasBulkLoggedData?: boolean;
  recoveryModel?: string;
  copyOnly?: boolean;
  incompleteMetadata?: boolean;
  snapshot?: boolean;
  timeZone?: string | null;
  position: number;
  type: number;
  database: string;
  finish: string;
  size: string;
  identity?: string;
  damaged?: boolean;
  invalidLsnRange?: boolean;
  chain?: {
    familyGuid: string;
    firstFork: string;
    lastFork: string;
    firstLsn: string;
    lastLsn: string;
    checkpointLsn?: string;
    baseGuid?: string;
    baseLsn?: string;
  };
}

export interface RestoreSelectionPlan {
  sets: RestoreBackupSet[];
  error: string;
  stopAt?: string;
  estimated: boolean;
  /** Zero-based index in sets of the first LOG whose job finish only suggests it could reach STOPAT. */
  firstPossibleStopIndex?: number;
}
interface RestoreDirectories {
  data: string;
  log: string;
}

export interface RestoreRecoveryOptions {
  recovery: "RECOVERY" | "NORECOVERY" | "STANDBY";
  standbyFile?: string;
  keepReplication?: boolean;
  restrictedUser?: boolean;
}

function identifier(name: string): string {
  if (!name.trim() || name.includes("\0") || name.length > 128) throw new Error("Invalid SQL Server database name");
  return quoteSqlServerIdentifier(name);
}

function literal(value: string): string {
  if (!value.trim() || value.includes("\0")) throw new Error("Invalid SQL Server value");
  return `N'${value.replaceAll("'", "''")}'`;
}

const windowsPath = /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i;

export function isServerPath(path: string): boolean {
  return !path.includes("\0") && (path.startsWith("/") || windowsPath.test(path));
}

function pathLiteral(path: string): string {
  if (!isServerPath(path)) throw new Error("An absolute SQL Server path is required");
  return literal(path);
}

export function joinServerPath(directory: string, name: string): string {
  if (windowsPath.test(directory)) return `${directory.replace(/[\\/]+$/, "")}\\${name}`;
  return `${directory.replace(/\/+$/, "")}/${name}`;
}

export function splitServerPath(path: string) {
  const separator = Math.max(path.lastIndexOf("/"), windowsPath.test(path) ? path.lastIndexOf("\\") : -1);
  return { directory: path.slice(0, separator + 1), name: path.slice(separator + 1) };
}

export function isRestoreFilePath(path: string): boolean {
  if (!isServerPath(path) || path !== path.trim() || /\p{Cc}/u.test(path)) return false;
  const root = path.match(windowsPath)?.[0];
  if (/^[\\/]{2}/.test(path) && (!root || /^[\\/]{2}[?.][\\/]/.test(path))) return false;
  const parts = root
    ? path
        .slice(root.length)
        .replace(/^[\\/]+/, "")
        .split(/[\\/]+/)
    : path.slice(1).split(/\/+/);
  return !!parts[parts.length - 1] && parts.every((part) => part !== "." && part !== ".." && (!root || (!invalidFileName.test(part) && !/[. ]$/.test(part))));
}

export function serverDirectoryTrail(path: string): string[] {
  if (!isServerPath(path)) return [];
  const windows = windowsPath.test(path);
  const normalized = windows ? path.replaceAll("/", "\\") : path;
  const root = windows ? normalized.match(/^(?:[a-z]:\\|\\\\[^\\]+\\[^\\]+)/i)?.[0] : "/";
  if (!root) return [];
  const trail = [root];
  for (const part of normalized
    .slice(root.length)
    .split(windows ? /\\+/ : /\/+/)
    .filter(Boolean)) {
    if (part === ".") continue;
    if (part === "..") trail.splice(Math.max(1, trail.length - 1));
    else trail.push(joinServerPath(trail[trail.length - 1]!, part));
  }
  return trail;
}

const invalidFileName = /[<>:"/\\|?*\p{Cc}]/u;

function fileNamePart(name: string): string {
  return name.replace(new RegExp(invalidFileName, "gu"), "_").replace(/[. ]+$/, "_");
}

export function isBackupFileName(name: string, kind: SqlServerBackupKind = "full"): boolean {
  return name === name.trim() && name.length > 4 && (kind === "log" ? /\.(bak|trn)$/i : /\.bak$/i).test(name) && !invalidFileName.test(name);
}

export function matchesServerExtension(name: string, extensions: readonly string[]): boolean {
  return !extensions.length || extensions.some((extension) => name.toLowerCase().endsWith(extension));
}

export function defaultBackupFileName(database: string, now = new Date(), kind: SqlServerBackupKind = "full"): string {
  const parts = [now.getFullYear(), now.getMonth() + 1, now.getDate(), now.getHours(), now.getMinutes(), now.getSeconds()];
  return `${fileNamePart(database)}-${parts.map((part) => String(part).padStart(2, "0")).join("")}.${kind === "log" ? "trn" : "bak"}`;
}

export const listServerDrivesSql = "EXEC master.dbo.xp_fixeddrives;";

export function listServerDirectorySql(directory: string): string {
  return `EXEC master.dbo.xp_dirtree ${pathLiteral(directory)}, 1, 1;`;
}

export const instanceDirectoriesSql = `SELECT CAST(SERVERPROPERTY('InstanceDefaultBackupPath') AS nvarchar(4000)) AS default_backup,
  CAST(SERVERPROPERTY('InstanceDefaultDataPath') AS nvarchar(4000)) AS default_data,
  CAST(SERVERPROPERTY('InstanceDefaultLogPath') AS nvarchar(4000)) AS default_log,
  (SELECT physical_name FROM sys.master_files WHERE database_id = 1 AND file_id = 1) AS data_file,
  (SELECT TOP (1) physical_name FROM sys.master_files WHERE database_id = 1 AND type = 1 ORDER BY file_id) AS log_file;`;
export const legacyBackupDirectorySql = "EXEC master.dbo.xp_instance_regread N'HKEY_LOCAL_MACHINE', N'SOFTWARE\\Microsoft\\MSSQLServer\\MSSQLServer', N'BackupDirectory';";

export function inspectPrimaryFileSql(path: string, option: 2 | 3): string {
  const check = `DBCC CHECKPRIMARYFILE (${pathLiteral(path)}, ${option}) WITH NO_INFOMSGS;`;
  if (option === 3) return check;
  // Convert sql_variant for the native driver; scope NOCOUNT to this batch on the pooled connection.
  const batch = `SET NOCOUNT ON;
DECLARE @metadata TABLE (property nvarchar(128), value sql_variant);
INSERT INTO @metadata EXEC(${literal(check)});
SELECT property, CONVERT(nvarchar(4000), value) AS value FROM @metadata;`;
  return `EXEC sys.sp_executesql ${literal(batch)};`;
}

export type BackupDevice = { kind: "disk" | "tape" | "url"; path: string; name?: string };
export type BackupComponent = { kind: "file" | "group"; name: string };
export type BackupFileChoice = BackupComponent & { group: string; readOnly: boolean };
export type BackupEncryptor = { kind: "certificate" | "asymmetric"; name: string };
export const backupEncryptionAlgorithms = ["AES_128", "AES_192", "AES_256", "TRIPLE_DES_3KEY"] as const;
type BackupAlgorithm = (typeof backupEncryptionAlgorithms)[number];
export interface BackupOptions {
  kind: SqlServerBackupKind;
  devices: readonly BackupDevice[];
  components?: readonly BackupComponent[];
  copyOnly?: boolean;
  media: "append" | "overwrite" | "format";
  checkMedia?: boolean;
  mediaName?: string;
  mediaDescription?: string;
  checksum?: boolean;
  continueOnError?: boolean;
  tail?: boolean;
  unloadTape?: boolean;
  name?: string;
  description?: string;
  expiration?: { days: number } | { date: string };
  compression?: "default" | "on" | "off";
  encryption?: { algorithm: BackupAlgorithm; encryptor: BackupEncryptor };
}

export function isDiskBackupPath(path: string): boolean {
  const { name } = splitServerPath(path);
  return !invalidFileName.test(name) && !/[. ]$/.test(name) && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:[. ]|$)/i.test(name) && isRestoreFilePath(path);
}

export function isAzureBackupUrl(path: string): boolean {
  if (!/^https:\/\/[a-z0-9]{3,24}\.blob\.core\.(?:windows\.net|chinacloudapi\.cn|usgovcloudapi\.net)\/[a-z0-9-]+\/[^\s?#\\]+$/.test(path) || path.length > 259 || /[\p{Cc}]/u.test(path)) return false;
  return path
    .split("/")
    .slice(4)
    .every((part) => part && !/^(?:\.|%2e){1,2}$/i.test(part));
}

function isTapeBackupPath(path: string): boolean {
  return /^\\\\\.\\TAPE\d+$/i.test(path);
}

export function backupDeviceKey({ kind, path }: BackupDevice): string {
  return kind === "tape" ? path.toUpperCase() : kind === "disk" ? comparableRestorePath(path) : path;
}

function backupDevicesClause(devices: readonly BackupDevice[]): string {
  const kind = devices[0]?.kind;
  if (!kind || devices.length > 64 || devices.some((device) => device.kind !== kind) || new Set(devices.map(backupDeviceKey)).size !== devices.length) throw new Error("Invalid SQL Server backup device list");
  return devices
    .map(({ path }) => {
      if (!(kind === "disk" ? isDiskBackupPath(path) : kind === "tape" ? isTapeBackupPath(path) : isAzureBackupUrl(path))) throw new Error("Invalid SQL Server backup device path");
      return `${kind.toUpperCase()} = ${literal(path)}`;
    })
    .join(", ");
}

export function backupDatabaseSql(database: string, settings: BackupOptions): string {
  const { kind, devices, media, components, copyOnly, tail, checksum, continueOnError, expiration, encryption } = settings;
  if ((kind === "log" && components?.length) || (tail && kind !== "log") || (database === "master" && (kind !== "full" || components?.length))) throw new Error("Invalid SQL Server backup type or components");
  const destination = backupDevicesClause(devices);
  const mediaKind = devices[0]!.kind;
  const url = mediaKind === "url";
  const options: string[] = [];
  const text = (key: string, value: string | undefined, limit: number, includeEmpty = false) => {
    if (value === undefined || (!value && !includeEmpty)) return;
    if (value.length > limit || value.includes("\0")) throw new Error("Invalid SQL Server backup metadata");
    options.push(`${key} = N'${value.replaceAll("'", "''")}'`);
  };
  if (url) {
    if (media !== "append") throw new Error("SQL Server URL backups cannot append or overwrite here");
  } else if (media === "format") {
    options.push("FORMAT");
    text("MEDIANAME", settings.mediaName, 128);
    text("MEDIADESCRIPTION", settings.mediaDescription, 255);
  } else {
    options.push(media === "overwrite" ? "INIT" : "NOINIT");
    if (settings.checkMedia) {
      options.push("NOSKIP");
      text("MEDIANAME", settings.mediaName ?? "", 128, true);
    } else if (media === "overwrite") options.push("SKIP");
  }
  if (kind === "differential") options.push("DIFFERENTIAL");
  else if (copyOnly && !tail) options.push("COPY_ONLY");
  if (tail) options.push("NO_TRUNCATE", "NORECOVERY");
  if (checksum) options.push("CHECKSUM");
  if (continueOnError && !tail) options.push("CONTINUE_AFTER_ERROR");
  text("NAME", settings.name, 128);
  text("DESCRIPTION", settings.description, 255);
  if (expiration && !url) {
    if ("days" in expiration) {
      if (!Number.isInteger(expiration.days) || expiration.days < 0 || expiration.days > 99999) throw new Error("Invalid SQL Server backup retention");
      options.push(`RETAINDAYS = ${expiration.days}`);
    } else {
      if (!isBackupExpirationDate(expiration.date)) throw new Error("Invalid SQL Server backup expiration date");
      options.push(`EXPIREDATE = '${expiration.date.replaceAll("-", "")}'`);
    }
  }
  if (settings.compression === "on") options.push("COMPRESSION");
  if (settings.compression === "off") options.push("NO_COMPRESSION");
  if (encryption) {
    if ((!url && media !== "format") || !backupEncryptionAlgorithms.includes(encryption.algorithm)) throw new Error("Invalid SQL Server backup encryption settings");
    options.push(`ENCRYPTION (ALGORITHM = ${encryption.algorithm}, SERVER ${encryption.encryptor.kind === "certificate" ? "CERTIFICATE" : "ASYMMETRIC KEY"} = ${identifier(encryption.encryptor.name)})`);
  }
  if (mediaKind === "tape") options.push(settings.unloadTape ? "UNLOAD" : "NOUNLOAD");
  options.push("STATS = 10");
  const files = components?.map(({ kind, name }) => `${kind === "file" ? "FILE" : "FILEGROUP"} = ${literal(name)}`).join(", ");
  return `BACKUP ${kind === "log" ? "LOG" : "DATABASE"} ${identifier(database)}${files ? ` ${files}` : ""} TO ${destination} WITH ${options.join(", ")};`;
}

export function isBackupExpirationDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < "1753-01-01") return false;
  const time = new Date(`${date}T00:00:00Z`);
  return Number.isFinite(time.getTime()) && time.toISOString().slice(0, 10) === date;
}

export function backupContentsSql(devices: readonly BackupDevice[], labelOnly = false): string {
  return `RESTORE ${labelOnly ? "LABELONLY" : "HEADERONLY"} FROM ${backupDevicesClause(devices)}${devices[0]?.kind === "tape" ? " WITH NOUNLOAD" : ""};`;
}

export type BackupMediaIdentity = { setId: string; familyId: string };
export const backupVerificationErrorMarker = "DBX_BACKUP_VERIFY_FAILED:";
export const backupDestinationChangedMarker = "DBX_BACKUP_DESTINATION_CHANGED";

const backupLabelTable = `(media_name nvarchar(128), media_set_id uniqueidentifier, family_count int,
  family_sequence int, media_family_id uniqueidentifier, media_sequence int, label_present tinyint,
  media_description nvarchar(255), software_name nvarchar(128), vendor_id int, media_date datetime,
  mirror_count int, is_compressed bit)`;

export function guardBackupDiskMedia(devices: readonly BackupDevice[], media: readonly (BackupMediaIdentity | undefined)[]): string {
  if (devices.length !== media.length || devices.some(({ kind }) => kind !== "disk")) throw new Error("Invalid SQL Server backup media approval");
  const checks = devices.map((device, index) => {
    const identity = media[index];
    if (identity) {
      const set = backupGuid(identity.setId);
      const family = backupGuid(identity.familyId);
      if (!set || !family) throw new Error("Invalid SQL Server backup media identity");
      return `  INSERT @dbx_label EXEC(${literal(backupContentsSql([device], true))});
  IF NOT EXISTS (SELECT 1 FROM @dbx_label WHERE media_set_id = '${set}' AND media_family_id = '${family}')
    THROW 51006, N'${backupDestinationChangedMarker}', 1;
  DELETE FROM @dbx_label;`;
    }
    return `  INSERT @dbx_disk EXEC master.dbo.xp_fileexist ${pathLiteral(device.path)};
  IF NOT EXISTS (SELECT 1 FROM @dbx_disk WHERE file_exists = 0 AND is_directory = 0 AND parent_exists = 1)
    THROW 51006, N'${backupDestinationChangedMarker}', 1;
  DELETE FROM @dbx_disk;`;
  });
  return `DECLARE @dbx_label TABLE ${backupLabelTable};
DECLARE @dbx_disk TABLE (file_exists int, is_directory int, parent_exists int);
BEGIN TRY
${checks.join("\n")}
END TRY
BEGIN CATCH
  THROW 51006, N'${backupDestinationChangedMarker}', 1;
END CATCH;
`;
}

export function backupWithVerificationSql(database: string, settings: BackupOptions): string {
  const { devices, checksum, unloadTape } = settings;
  const kind = devices[0]?.kind;
  const backup = backupDatabaseSql(database, kind === "tape" && unloadTape ? { ...settings, unloadTape: false } : settings);
  const options = ["STOP_ON_ERROR"];
  if (checksum) options.push("CHECKSUM");
  if (kind === "tape") options.push(unloadTape ? "UNLOAD" : "NOUNLOAD");
  if (kind !== "url") options.unshift("FILE = @dbx_position");
  const verify = `RESTORE VERIFYONLY FROM ${backupDevicesClause(devices)} WITH ${options.join(", ")};`;
  const type = settings.kind === "log" ? "L" : settings.components?.length ? (settings.kind === "differential" ? "G" : "F") : settings.kind === "differential" ? "I" : "D";
  const name = `N'${(settings.name ?? "").replaceAll("'", "''")}'`;
  // Backup history keeps the original path when a media file is moved or renamed.
  const findPosition =
    kind === "url"
      ? ""
      : `  DECLARE @dbx_written_label TABLE ${backupLabelTable};
  INSERT @dbx_written_label EXEC(${literal(backupContentsSql([devices[0]!], true))});
  SELECT @dbx_position = CASE WHEN COUNT_BIG(*) = 1 AND MAX(CONVERT(int, b.is_damaged)) = 0 THEN MAX(CONVERT(int, b.position)) END
  FROM msdb.dbo.backupset AS b JOIN msdb.dbo.backupmediaset AS m ON m.media_set_id = b.media_set_id
  JOIN @dbx_written_label AS l ON l.media_set_id = m.media_uuid
  WHERE b.backup_set_id > @dbx_before AND b.database_name = ${literal(database)} AND b.type = '${type}' AND ISNULL(b.name, N'') = ${name}
    AND m.media_family_count = ${devices.length};
  IF @dbx_position IS NULL THROW 51004, N'Could not identify exactly one new, undamaged backup set on the selected devices.', 1;
`;
  return `DECLARE @dbx_written bit = 0;
${kind === "url" ? "" : "DECLARE @dbx_before int = (SELECT ISNULL(MAX(backup_set_id), 0) FROM msdb.dbo.backupset), @dbx_position int;\n"}BEGIN TRY
  ${backup}
  SET @dbx_written = 1;
${findPosition}  ${verify}
END TRY
BEGIN CATCH
  IF @dbx_written = 0 THROW;
  DECLARE @dbx_verify_error nvarchar(2048) = LEFT(REPLACE(CONCAT(N'${backupVerificationErrorMarker} ', ERROR_MESSAGE()), N'%', N'%%'), 2047);
  THROW 51005, @dbx_verify_error, 1;
END CATCH;`;
}

export const backupDatabasesSql = "SELECT name, database_id, recovery_model_desc FROM sys.databases WHERE database_id <> 2 AND source_database_id IS NULL ORDER BY name;";
export const backupServerSettingsSql = `SELECT CONVERT(nvarchar(128), SERVERPROPERTY('ProductVersion')) AS product_version,
  CONVERT(nvarchar(128), SERVERPROPERTY('Edition')) AS edition,
  CAST((SELECT value_in_use FROM sys.configurations WHERE name = 'media retention') AS int) AS media_retention,
  CONVERT(char(10), GETDATE(), 23) AS server_date;`;
export const backupRegisteredDevicesSql = "SELECT name, type, physical_name FROM sys.backup_devices WHERE type IN (2, 5) ORDER BY name;";
export const backupTapeDevicesSql = "EXEC master.sys.xp_get_tape_devices;";
export const backupEncryptorsSql = `SELECT N'certificate' AS kind, name FROM master.sys.certificates WHERE pvt_key_encryption_type = 'MK' AND LEFT(name, 2) <> N'##'
UNION ALL SELECT N'asymmetric', name FROM master.sys.asymmetric_keys WHERE cryptographic_provider_guid IS NOT NULL ORDER BY kind, name;`;

export function backupFileChoicesSql(database: string): string {
  const db = identifier(database);
  return `SELECT g.name AS filegroup_name, g.is_read_only, f.name AS file_name
FROM ${db}.sys.filegroups AS g LEFT JOIN ${db}.sys.database_files AS f ON f.data_space_id = g.data_space_id
ORDER BY g.name, f.name;`;
}

function rowsFor(result: ResultRows, columns: string) {
  if (!complete(result) || result.columns.join(",").toLowerCase() !== columns) throw new Error("Incomplete SQL Server backup metadata");
  return result.rows;
}

export function readBackupDatabases(result: ResultRows) {
  return rowsFor(result, "name,database_id,recovery_model_desc").flatMap(([name, id, model]) => (typeof name === "string" && databaseId(id) && (model === "FULL" || model === "SIMPLE" || model === "BULK_LOGGED") ? [{ name, id: databaseId(id)!, model }] : []));
}

export function readBackupServerSettings(result: ResultRows) {
  const [version, edition, retention, date] = rowsFor(result, "product_version,edition,media_retention,server_date")[0] ?? [];
  const major = typeof version === "string" ? Number(version.split(".")[0]) : 0;
  const restricted = typeof edition === "string" && /express|web/i.test(edition);
  return { url: major >= 13, encryption: major >= 12 && !restricted, compression: major >= 10 && !restricted, retention: retention === null ? undefined : Number(retention), date: typeof date === "string" ? date : "" };
}

export function readBackupDevices(result: ResultRows): BackupDevice[] {
  return rowsFor(result, "name,type,physical_name").flatMap<BackupDevice>(([name, type, path]) => {
    if (typeof name !== "string" || typeof path !== "string") return [];
    if (Number(type) === 2 && isDiskBackupPath(path)) return [{ kind: "disk", name, path }];
    if (Number(type) === 5 && isTapeBackupPath(path)) return [{ kind: "tape", name, path }];
    return [];
  });
}

export function readBackupTapes(result: ResultRows): BackupDevice[] {
  if (!complete(result) || result.columns.length !== 1) return [];
  return result.rows.flatMap(([path]) => (typeof path === "string" && isTapeBackupPath(path.trim()) ? [{ kind: "tape", path: path.trim() }] : []));
}

export function readBackupEncryptors(result: ResultRows): BackupEncryptor[] {
  return rowsFor(result, "kind,name").flatMap(([kind, name]) => (typeof name === "string" && name.trim() && (kind === "certificate" || kind === "asymmetric") ? [{ kind, name }] : []));
}

export function readBackupFileChoices(result: ResultRows): BackupFileChoice[] {
  const groups = new Map<string, BackupFileChoice>();
  const files: BackupFileChoice[] = [];
  for (const [group, flag, file] of rowsFor(result, "filegroup_name,is_read_only,file_name")) {
    const readOnly = bit(flag);
    if (typeof group !== "string" || readOnly === undefined || typeof file !== "string") continue;
    groups.set(group, { kind: "group", name: group, group, readOnly });
    files.push({ kind: "file", name: file, group, readOnly });
  }
  return [...groups.values()].flatMap((group) => [group, ...files.filter((file) => file.group === group.name)]);
}

export function readBackupMediaId(result: ResultRows): BackupMediaIdentity | undefined {
  if (!complete(result) || result.rows.length !== 1) return undefined;
  const columns = result.columns.map((column) => column.toLowerCase());
  const setId = backupGuid(result.rows[0][columns.indexOf("mediasetid")]);
  const familyId = backupGuid(result.rows[0][columns.indexOf("mediafamilyid")]);
  return setId && familyId ? { setId, familyId } : undefined;
}

export function readRestoreMediaLabel(result: ResultRows): (BackupMediaIdentity & { familyCount?: number; sequence?: number }) | undefined {
  const [row] = result.rows;
  const columns = result.columns.map((column) => column.toLowerCase());
  if (!row || row.length !== columns.length || new Set(columns).size !== columns.length) return undefined;
  if (columns.some((_, index) => row[index] === undefined)) return undefined;
  const identity = readBackupMediaId(result);
  if (!identity) return undefined;

  const countColumn = columns.indexOf("familycount");
  const sequenceColumn = columns.indexOf("familysequencenumber");
  const familyCount = databaseId(row[countColumn]);
  const sequence = databaseId(row[sequenceColumn]);
  if ((countColumn >= 0 && familyCount === undefined) || (sequenceColumn >= 0 && sequence === undefined)) return undefined;
  if (familyCount !== undefined && sequence !== undefined && sequence > familyCount) return undefined;
  return { ...identity, familyCount, sequence };
}

export function readBackupContents(result: ResultRows) {
  if (!complete(result)) throw new Error("Incomplete SQL Server backup header");
  const keys = ["position", "backuptype", "databasename", "backupname", "backupfinishdate", "backupsetguid", "isdamaged"].map((key) => result.columns.findIndex((column) => column.toLowerCase() === key));
  if (keys.slice(0, 5).some((key) => key < 0)) throw new Error("Invalid SQL Server backup header");
  return result.rows.flatMap((row) => {
    const [position, type, database, name, finish, guid, damaged] = keys.map((key) => row[key]);
    const file = databaseId(position);
    return file ? [{ position: file, type: Number(type), database: typeof database === "string" ? database : "", name: typeof name === "string" ? name : "", finish: typeof finish === "string" ? finish : "", guid: backupGuid(guid), damaged: bit(damaged) }] : [];
  });
}

export function restoreHeaderSql(path: string): string {
  return `RESTORE HEADERONLY FROM DISK = ${pathLiteral(path)};`;
}

function backupPosition(position: number): number {
  if (!Number.isSafeInteger(position) || position <= 0) throw new Error("Invalid SQL Server backup position");
  return position;
}

export function restoreFileListSql(path: string, position: number): string {
  return `RESTORE FILELISTONLY FROM DISK = ${pathLiteral(path)} WITH FILE = ${backupPosition(position)};`;
}

export function restoreTargetSql(target: string): string {
  return `SELECT d.name, d.database_id, d.state, d.recovery_model_desc, d.is_in_standby, d.user_access
FROM (SELECT 1 AS anchor) AS a LEFT JOIN sys.databases AS d ON d.name = ${literal(target)};`;
}

export const restoreTargetChangedMarker = "DBX_RESTORE_TARGET_CHANGED";

export function guardRestoreTargetSql(target: string, expectedId: number | null | "createdInSession", statement: string): string {
  const currentId = `DB_ID(${literal(target)})`;
  let changed: string;
  if (expectedId === "createdInSession") {
    changed = `NOT EXISTS (SELECT 1 FROM #dbx_restore_target WHERE database_id = ${currentId})`;
  } else if (expectedId === null) {
    changed = `${currentId} IS NOT NULL`;
  } else {
    if (!Number.isInteger(expectedId) || expectedId <= 0 || expectedId > 2147483647) throw new Error("Invalid SQL Server database ID");
    changed = `ISNULL(${currentId}, 0) <> ${expectedId}`;
  }
  return `IF ${changed}
BEGIN
  RAISERROR(N'${restoreTargetChangedMarker}', 16, 1);
  RETURN;
END;
${statement}`;
}

export function skipRecoveredLogSql(target: string, expectedId: number | null, statement: string): string {
  const id = expectedId === null ? "(SELECT database_id FROM #dbx_restore_target)" : backupPosition(expectedId);
  return `IF EXISTS (SELECT 1 FROM sys.databases WHERE name = ${literal(target)} AND database_id = ${id} AND state = 0 AND is_in_standby = 0) RETURN;\n${statement}`;
}

export function rememberRestoreTargetSql(target: string, statement: string): string {
  return `CREATE TABLE #dbx_restore_target (database_id int NOT NULL PRIMARY KEY);
${statement}
IF @@ERROR <> 0 RETURN;
INSERT INTO #dbx_restore_target (database_id) VALUES (DB_ID(${literal(target)}));`;
}

export function backupTailLogSql(target: string, path: string, leaveRestoring: boolean, offline: boolean): string {
  if (!isRestoreFilePath(path) || !isBackupFileName(splitServerPath(path).name, "log")) throw new Error("Invalid SQL Server tail-log destination");
  return `BACKUP LOG ${identifier(target)} TO DISK = ${pathLiteral(path)} WITH NOINIT${offline ? ", NO_TRUNCATE" : ""}${leaveRestoring ? ", NORECOVERY" : ""}, STATS = 10;`;
}

type RestoreAccessMode = "SINGLE_USER" | "MULTI_USER" | "RESTRICTED_USER";

export function alterRestoreAccessSql(target: string, mode: RestoreAccessMode): string {
  return `ALTER DATABASE ${identifier(target)} SET ${mode} WITH ROLLBACK IMMEDIATE;`;
}

export function finalizeRestoreSql(target: string, options: RestoreRecoveryOptions): string {
  return `RESTORE DATABASE ${identifier(target)} WITH ${restoreRecoveryClauses(options).join(", ")};`;
}

export function recoverRestoreAccessSql(target: string, id: number, mode: Exclude<RestoreAccessMode, "SINGLE_USER">): string {
  return `IF EXISTS (SELECT 1 FROM sys.databases WHERE database_id = ${backupPosition(id)} AND name = ${literal(target)} AND state = 0 AND user_access = 1)\n  ${alterRestoreAccessSql(target, mode)}`;
}

export const restoreFileOwnersSql = `SELECT database_id, physical_name, HAS_PERMS_BY_NAME(NULL, NULL, N'VIEW ANY DEFINITION') AS can_view_all FROM sys.master_files;`;

export function restoreFileExistsSql(path: string): string {
  return `EXEC master.dbo.xp_fileexist ${pathLiteral(path)};`;
}

function complete(result: ResultRows): boolean {
  return !result.truncated && !result.has_more && !result.execution_error;
}

function directoryPath(preferred: unknown, fallback?: unknown): string {
  if (typeof preferred === "string" && isServerPath(preferred)) return preferred;
  if (typeof fallback === "string" && isServerPath(fallback)) return splitServerPath(fallback).directory;
  return "";
}

export function readInstanceDirectories(result: ResultRows) {
  if (!complete(result) || result.rows.length !== 1 || result.columns.join(",").toLowerCase() !== "default_backup,default_data,default_log,data_file,log_file") return undefined;
  const [backup, data, log, dataFile, logFile] = result.rows[0];
  return { backup: directoryPath(backup), data: directoryPath(data, dataFile), log: directoryPath(log, logFile) };
}

export function readLegacyBackupDirectory(result: ResultRows): string {
  const data = result.columns.findIndex((column) => column.toLowerCase() === "data");
  return complete(result) && result.rows.length === 1 ? directoryPath(result.rows[0][data]) : "";
}

export function readPrimaryDatabaseName(result: ResultRows): string | undefined {
  if (!complete(result) || result.columns.join(",").toLowerCase() !== "property,value") return undefined;
  const name = result.rows.find(([property]) => typeof property === "string" && property.trim().toLowerCase() === "database name")?.[1];
  return typeof name === "string" && name.trim() && name.length <= 128 ? name : undefined;
}

export function readPrimaryFiles(result: ResultRows): AttachFile[] | undefined {
  if (!complete(result) || result.columns.join(",").toLowerCase() !== "status,fileid,name,filename") return undefined;
  const files: AttachFile[] = [];
  const ids = new Set<number>();
  for (const [rawStatus, rawId, , rawPath] of result.rows) {
    const id = databaseId(rawId);
    const status = databaseId(rawStatus);
    const originalPath = typeof rawPath === "string" ? rawPath.trimEnd() : "";
    const { name } = splitServerPath(originalPath);
    if (!id || !status || ids.has(id) || !isServerPath(originalPath) || !name || name === "." || name === "..") return undefined;
    ids.add(id);
    // CHECKPRIMARYFILE returns the legacy sysfiles status bits: 0x40 marks a log, regardless of its extension.
    const kind = status & 0x40 ? "log" : id === 1 ? "primary" : "data";
    files.push({ id, kind, originalPath });
  }
  if (!files.some(({ kind }) => kind === "primary") || !files.some(({ kind }) => kind === "log")) return undefined;
  return files.sort((a, b) => a.id - b.id);
}

function bit(value: unknown): boolean | undefined {
  if (value === 1 || value === "1" || value === true) return true;
  if (value === 0 || value === "0" || value === false) return false;
  return undefined;
}

function databaseId(value: unknown): number | undefined {
  const id = typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value)) ? Number(value) : NaN;
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

export function readRestoreTarget(result: ResultRows) {
  if (!complete(result) || result.rows.length !== 1 || result.columns.join(",").toLowerCase() !== "name,database_id,state,recovery_model_desc,is_in_standby,user_access") return undefined;
  const [name, rawId, state, recoveryModel, standby, rawAccess] = result.rows[0];
  if (name === null && rawId === null) return { database: null };
  const id = databaseId(rawId);
  const inStandby = bit(standby);
  const access = rawAccess === 0 || rawAccess === "0" ? "MULTI_USER" : rawAccess === 1 || rawAccess === "1" ? "SINGLE_USER" : rawAccess === 2 || rawAccess === "2" ? "RESTRICTED_USER" : undefined;
  if (typeof name !== "string" || !name.trim() || !id || inStandby === undefined || !access) return undefined;
  return { database: { name, id, access, online: state === 0 || state === "0", restoring: state === 1 || state === "1", offline: state === 6 || state === "6", inStandby, logBackupSupported: recoveryModel === "FULL" || recoveryModel === "BULK_LOGGED" } as const };
}

export function comparableRestorePath(path: string): string {
  return windowsPath.test(path)
    ? path
        .replaceAll("/", "\\")
        .replace(/(?!^)\\{2,}/g, "\\")
        .toLowerCase()
    : path.replace(/\/{2,}/g, "/");
}

export function readRestoreFileOwners(result: ResultRows) {
  if (!complete(result) || !result.rows.length || result.columns.join(",").toLowerCase() !== "database_id,physical_name,can_view_all") return undefined;
  const owners = new Map<string, Set<number>>();
  const databases = new Set<number>();
  let canViewAll = true;
  for (const [rawId, name, view] of result.rows) {
    const id = databaseId(rawId);
    if (!id || typeof name !== "string" || !isServerPath(name)) return undefined;
    const path = comparableRestorePath(name);
    const ids = owners.get(path) ?? new Set<number>();
    ids.add(id);
    owners.set(path, ids);
    databases.add(id);
    canViewAll &&= bit(view) === true;
  }
  return { owners, databases, canViewAll };
}

type PathStatus = "free" | "occupied" | "unknown";

export function readServerFileStatus(result: ResultRows) {
  // xp_fileexist returns these three flags in a fixed order, but localizes their column names.
  if (!complete(result) || result.columns.length !== 3 || result.rows.length !== 1 || result.rows[0].length !== 3) return "unknown";
  const [file, directory, parent] = result.rows[0].map(bit);
  if (file === true && directory === false) return "file";
  if (file === false && directory === true) return "directory";
  return file === false && directory === false && parent === true ? "missing" : "unknown";
}

export function readServerPathStatus(result: ResultRows): PathStatus {
  const status = readServerFileStatus(result);
  return status === "file" || status === "directory" ? "occupied" : status === "missing" ? "free" : "unknown";
}

export async function planRestoreMoves(target: string, files: RestoreFile[], directories: RestoreDirectories, available: (path: string) => Promise<boolean>, used = new Set<string>()): Promise<RestoreMove[]> {
  const moves: RestoreMove[] = [];
  for (const { logicalName, physicalName, type } of files) {
    const { name } = splitServerPath(physicalName);
    const directory = type === "L" ? directories.log : directories.data;
    if (!name || !isServerPath(directory)) throw new Error("Invalid SQL Server restore file location");
    const original = fileNamePart(name);
    const extension = original.lastIndexOf(".") > 0 ? original.slice(original.lastIndexOf(".")) : "";
    const stem = `${fileNamePart(target)}_${fileNamePart(logicalName)}`;
    let found = false;
    for (let suffix = 0; suffix <= 100; suffix += 1) {
      const file = suffix === 0 ? original : `${stem}${suffix > 1 ? `_${suffix}` : ""}${extension}`;
      const destination = joinServerPath(directory, file);
      const key = comparableRestorePath(destination);
      if (used.has(key) || !(await available(destination))) continue;
      used.add(key);
      moves.push({ logicalName, physicalName: destination });
      found = true;
      break;
    }
    if (!found) throw new Error("Could not find an available SQL Server restore file name");
  }
  return moves;
}

export function restoreSetKey(set: Pick<RestoreBackupSet, "sourcePath" | "position">): string {
  return JSON.stringify([comparableRestorePath(set.sourcePath ?? ""), set.position]);
}

function validRestoreLsnRange(type: number, firstLsn: string, lastLsn: string): boolean {
  if (!/^\d{1,25}$/.test(firstLsn) || !/^\d{1,25}$/.test(lastLsn)) return false;
  const first = BigInt(firstLsn);
  const last = BigInt(lastLsn);
  return first < last || (type === 5 && first === last);
}

function orderedRestoreChain(sets: readonly RestoreBackupSet[], timed = false): RestoreBackupSet[] | undefined {
  const full = sets.find((set) => set.type === 1);
  if (!full || sets.some((set) => !set.identity || set.damaged || set.snapshot || !Number.isSafeInteger(set.position) || set.position < 1)) return;
  const sources = new Set(sets.map((set) => comparableRestorePath(set.sourcePath ?? "")));
  if (sets.some((set) => set.sourcePath !== undefined && !isRestoreFilePath(set.sourcePath))) return;
  if (new Set(sets.map(restoreSetKey)).size !== sets.length || new Set(sets.map((set) => set.identity)).size !== sets.length) return;
  if (sets.some(({ type, chain, invalidLsnRange }) => invalidLsnRange || (chain && !validRestoreLsnRange(type, chain.firstLsn, chain.lastLsn)))) return;
  const hasIncompleteTail = sets.some((set) => set.incompleteMetadata);
  if (hasIncompleteTail) {
    // The dialog checks each FILELIST and revalidates the header and target per step on these paths.
    if (sources.size === 1 && !timed) return;
    if (sets.some((set) => set.incompleteMetadata && (set.type !== 2 || set.damaged !== false))) return;
  }
  if (sources.size > 1 || hasIncompleteTail) {
    if (sources.has("") || sets.some(({ identity }) => !identity?.startsWith("guid:") || !backupGuid(identity.slice(5)))) return;
  }
  if (sets.length === 1) return [full];
  if (sets.some(({ chain }) => !chain?.familyGuid || !chain.firstFork || chain.lastFork !== chain.firstFork)) return;
  const ordered = [...sets];
  if (sources.size > 1) {
    const rank = (type: number) => (type === 1 ? 0 : type === 5 ? 1 : 2);
    ordered.sort((left, right) => {
      const type = rank(left.type) - rank(right.type);
      if (type) return type;
      const a = BigInt(left.chain!.lastLsn);
      const b = BigInt(right.chain!.lastLsn);
      return a === b ? 0 : a < b ? -1 : 1;
    });
  }
  if (ordered[0] !== full) return;
  let previous = full;
  for (const set of ordered.slice(1)) {
    const chain = set.chain!;
    const prior = previous.chain!;
    if (previous.incompleteMetadata || set.database !== full.database || chain.familyGuid !== prior.familyGuid || chain.firstFork !== prior.lastFork) return;
    if ((sources.size === 1 && set.position <= previous.position) || BigInt(chain.lastLsn) <= BigInt(prior.lastLsn)) return;
    if (set.type === 5) {
      if (previous !== full || full.copyOnly || !chain.baseGuid || full.identity !== `guid:${chain.baseGuid}`) return;
      // SMO's single-base samples use the full's checkpoint. Legacy headers may supply only FirstLSN.
      if (chain.baseLsn !== (prior.checkpointLsn ?? prior.firstLsn)) return;
    } else if (set.type !== 2 || BigInt(chain.firstLsn) > BigInt(prior.lastLsn)) return;
    previous = set;
  }
  return ordered;
}

export function isRestoreChainCompatible(sets: readonly RestoreBackupSet[]): boolean {
  return !!orderedRestoreChain(sets);
}

function restoreWallTime(value: string | undefined): string | undefined {
  const parts = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/.exec(value ?? "");
  if (!parts || !isBackupExpirationDate(parts[1]) || +parts[2] > 23 || +parts[3] > 59 || +(parts[4] ?? 0) > 59) return;
  const fraction = (parts[5] ?? "").padEnd(3, "0");
  // SQL Server datetime represents 1/300 s ticks, displayed as .000, .003, .007, ...
  if (Math.round(Math.round(+fraction * 0.3) / 0.3) !== +fraction) return;
  return `${parts[1]}T${parts[2]}:${parts[3]}:${parts[4] ?? "00"}${fraction === "000" ? "" : `.${fraction}`}`;
}

export function planRestoreSelection(sets: readonly RestoreBackupSet[], stopAt?: string): RestoreSelectionPlan {
  const fail = (error: string) => ({ sets: [], error, estimated: false });
  const ordered = orderedRestoreChain(sets, stopAt !== undefined);
  if (!ordered) return fail("incompatibleRestoreChain");
  if (stopAt === undefined) return { sets: ordered, error: "", estimated: false };
  const time = restoreWallTime(stopAt);
  if (!time) return fail("restoreTimeInvalid");
  if (!ordered.some((set) => set.type === 2)) return fail("restoreTimeNeedsLog");

  const zones = new Set<string>();
  let missingZone = false;
  let usedJobFinish = false;
  let priorExact: string | undefined;
  let firstCandidate: number | undefined;
  for (const [i, set] of ordered.entries()) {
    if (set.timeZone == null) missingZone = true;
    else zones.add(set.timeZone);
    if (zones.size > 1) return fail("restoreTimeUnconfirmed");
    if (set.type !== 2) {
      const finish = restoreWallTime(set.finish);
      if (!finish) return fail("restoreTimeUnconfirmed");
      if (finish >= time) return fail("restoreTimeBeforeData");
      continue;
    }
    if (set.recoveryModel === "SIMPLE") return fail("restoreTimeUnconfirmed");
    const exact = restoreWallTime(set.lastValidRestoreTime);
    if (set.lastValidRestoreTime && !exact) return fail("restoreTimeUnconfirmed");
    if (exact && priorExact && exact < priorExact) return fail("restoreTimeUnconfirmed");
    if (exact) priorExact = exact;
    else usedJobFinish = true;
    const end = exact ?? restoreWallTime(set.finish);
    if (!end) return fail("restoreTimeUnconfirmed");
    if (exact && end <= time) {
      firstCandidate = undefined;
      continue;
    }
    if (exact || end >= time) firstCandidate ??= i;
    // A job's finish time is an estimate and can be out of LSN order; only an exact boundary rules out an earlier candidate.
    if (firstCandidate === undefined || (!exact && i < ordered.length - 1)) continue;
    const prefix = ordered.slice(0, i + 1);
    for (const candidate of prefix.slice(firstCandidate)) {
      if (candidate.hasBulkLoggedData === true) return fail("restoreTimeBulk");
      if (candidate.hasBulkLoggedData === undefined) return fail("restoreTimeUnconfirmed");
    }
    return {
      sets: prefix,
      stopAt: time,
      error: "",
      estimated: usedJobFinish || (missingZone && zones.size > 0) || prefix.some((backup) => backup.timeZone === null),
      firstPossibleStopIndex: prefix[firstCandidate].lastValidRestoreTime ? undefined : firstCandidate,
    };
  }
  return fail("restoreTimeNotCovered");
}

function restoreRecoveryClauses({ recovery, standbyFile, keepReplication, restrictedUser }: RestoreRecoveryOptions): string[] {
  if (recovery === "RECOVERY") return ["RECOVERY", ...(keepReplication ? ["KEEP_REPLICATION"] : []), ...(restrictedUser ? ["RESTRICTED_USER"] : [])];
  if (keepReplication || restrictedUser) throw new Error("These SQL Server restore options require RECOVERY");
  if (recovery === "NORECOVERY") return ["NORECOVERY"];
  if (recovery === "STANDBY" && standbyFile && isRestoreFilePath(standbyFile)) return [`STANDBY = ${pathLiteral(standbyFile)}`];
  throw new Error("Invalid SQL Server recovery state or standby file");
}

export function restoreSequenceSql(target: string, path: string, sets: readonly RestoreBackupSet[], moves: RestoreMove[], replace: boolean, recovery: RestoreRecoveryOptions = { recovery: "RECOVERY" }, stopAt?: string): string[] {
  const plan = planRestoreSelection(sets, stopAt);
  if (!moves.length || plan.error) throw new Error("Invalid SQL Server restore sequence");
  const [finalState, ...finalFlags] = restoreRecoveryClauses(recovery);
  return plan.sets.map(({ position, type, sourcePath }, index) => {
    const useFinalState = index === plan.sets.length - 1 || (recovery.recovery === "RECOVERY" && plan.firstPossibleStopIndex !== undefined && index >= plan.firstPossibleStopIndex);
    const options = [`FILE = ${backupPosition(position)}`, useFinalState ? finalState : "NORECOVERY", "STATS = 10"];
    if (plan.stopAt) options.push(`STOPAT = '${plan.stopAt}'`);
    // Explicit MOVE pins the approved paths even when they match the original backup paths.
    if (type !== 2) options.push(...moves.map(({ logicalName, physicalName }) => `MOVE ${literal(logicalName)} TO ${pathLiteral(physicalName)}`));
    if (replace && index === 0) options.push("REPLACE");
    if (useFinalState) options.push(...finalFlags);
    return `RESTORE ${type === 2 ? "LOG" : "DATABASE"} ${identifier(target)} FROM DISK = ${pathLiteral(sourcePath ?? path)} WITH ${options.join(", ")};`;
  });
}

export function attachDatabaseSql(database: string, paths: string[], rebuildLog = false): string {
  if (!paths.length || new Set(paths.map(comparableRestorePath)).size !== paths.length) throw new Error("Invalid SQL Server attach file list");
  const files = paths.map((path) => `(FILENAME = ${pathLiteral(path)})`).join(", ");
  return `CREATE DATABASE ${identifier(database)} ON ${files} FOR ${rebuildLog ? "ATTACH_REBUILD_LOG" : "ATTACH"};`;
}

function backupGuid(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value.trim())) return undefined;
  const guid = value.trim().toLowerCase();
  return guid === "00000000-0000-0000-0000-000000000000" ? undefined : guid;
}

function backupInteger(value: unknown): string | undefined {
  const text = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;
  return typeof text === "string" && /^\d{1,25}$/.test(text) ? BigInt(text).toString() : undefined;
}

function restoreTimeZone(value: unknown): string | undefined {
  if (typeof value === "string") {
    const zone = value.trim();
    if (!/^[+-]?\d+$/.test(zone)) return zone || undefined;
    value = Number(zone);
  }
  // Numeric backup offsets are in quarter hours, from -48 to +48. 127 means unknown.
  return typeof value === "number" && Number.isInteger(value) && value >= -48 && value <= 48 ? String(value) : undefined;
}

export function readRestoreHeader(result: ResultRows, sourcePath?: string): RestoreBackupSet[] | undefined {
  if (!complete(result) || !result.rows.length || (sourcePath !== undefined && !isRestoreFilePath(sourcePath))) return undefined;
  const columns = result.columns.map((column) => column.toLowerCase());
  if (new Set(columns).size !== columns.length || result.rows.some((row) => row.length !== columns.length)) return undefined;
  const column = (name: string) => columns.indexOf(name);
  const [lastTimeColumn, modelColumn, bulkColumn, copyColumn, incompleteColumn, snapshotColumn, flagsColumn, zoneColumn] = ["lastvalidrestoretime", "recoverymodel", "hasbulkloggeddata", "iscopyonly", "hasincompletemetadata", "issnapshot", "flags", "timezone"].map(column);
  const [positionColumn, typeColumn, databaseColumn, finishColumn, sizeColumn, guidColumn] = ["position", "backuptype", "databasename", "backupfinishdate", "backupsize", "backupsetguid"].map(column);
  const [firstLsnColumn, lastLsnColumn, checkpointColumn, baseLsnColumn, baseGuidColumn] = ["firstlsn", "lastlsn", "checkpointlsn", "differentialbaselsn", "differentialbaseguid"].map(column);
  const [familyColumn, firstForkColumn, lastForkColumn, damagedColumn] = ["familyguid", "firstrecoveryforkid", "recoveryforkid", "isdamaged"].map(column);
  const sets = new Map<number, RestoreBackupSet>();
  for (const row of result.rows) {
    const position = databaseId(row[positionColumn]);
    const type = databaseId(row[typeColumn]);
    const database = row[databaseColumn];
    if (!position || !type || typeof database !== "string" || !database.trim() || sets.has(position)) return undefined;
    const finish = typeof row[finishColumn] === "string" ? row[finishColumn].trim() : "";
    const rawSize = row[sizeColumn];
    // Keep numeric(20,0) as text rather than rounding it through JS numbers.
    const sizeText = typeof rawSize === "number" && Number.isSafeInteger(rawSize) ? String(rawSize) : rawSize;
    const size = typeof sizeText === "string" && /^\d+$/.test(sizeText) ? sizeText : "";
    const guid = backupGuid(row[guidColumn]);
    const identity = guidColumn >= 0 ? (guid ? `guid:${guid}` : undefined) : finish && size ? JSON.stringify([position, finish, size]) : undefined;
    const firstLsn = backupInteger(row[firstLsnColumn]);
    const lastLsn = backupInteger(row[lastLsnColumn]);
    const familyGuid = backupGuid(row[familyColumn]);
    const firstFork = backupGuid(row[firstForkColumn]);
    const lastFork = backupGuid(row[lastForkColumn]);
    const flags = backupInteger(row[flagsColumn]);
    const flag = (index: number, mask: number) => {
      const explicit = bit(row[index]);
      if (explicit === true || flags === undefined) return explicit;
      return (BigInt(flags) & BigInt(mask)) !== 0n;
    };
    // A contradictory range must not fall through to the legacy single-FULL path with no chain metadata.
    const invalidLsnRange = (row[firstLsnColumn] != null && !firstLsn) || (row[lastLsnColumn] != null && !lastLsn) || (!!firstLsn && !!lastLsn && !validRestoreLsnRange(type, firstLsn, lastLsn));
    const chain =
      !invalidLsnRange && firstLsn && lastLsn && familyGuid && firstFork && lastFork
        ? {
            familyGuid,
            firstFork,
            lastFork,
            firstLsn,
            lastLsn,
            checkpointLsn: backupInteger(row[checkpointColumn]),
            baseGuid: backupGuid(row[baseGuidColumn]),
            baseLsn: backupInteger(row[baseLsnColumn]),
          }
        : undefined;
    const text = (index: number) => (typeof row[index] === "string" ? row[index].trim() || undefined : undefined);
    const zone = row[zoneColumn];
    // SQL Server 2025 can report inconsistent numeric offsets in full and differential headers from the same server.
    const needsHistory = (type === 1 || type === 5) && (typeof zone === "number" || (typeof zone === "string" && /^[+-]?\d+$/.test(zone.trim())));
    sets.set(position, {
      position,
      type,
      database,
      finish,
      size,
      identity,
      chain,
      sourcePath,
      invalidLsnRange,
      damaged: flag(damagedColumn, 32),
      snapshot: flag(snapshotColumn, 2),
      incompleteMetadata: flag(incompleteColumn, 128),
      hasBulkLoggedData: flag(bulkColumn, 1),
      copyOnly: flag(copyColumn, 1024),
      recoveryModel: text(modelColumn)?.toUpperCase(),
      lastValidRestoreTime: text(lastTimeColumn),
      timeZone: needsHistory ? null : restoreTimeZone(zone),
    });
  }
  return [...sets.values()].sort((a, b) => a.position - b.position);
}

export async function readRestoreDeviceHeader(result: ResultRows, path: string, query: (sql: string) => Promise<ResultRows>) {
  const sets = readRestoreHeader(result, path);
  if (!sets) return;
  const ids = sets.flatMap(({ timeZone, identity }) => (timeZone === null && identity?.startsWith("guid:") ? [identity.slice(5)] : []));
  if (!ids.length) return sets;
  const history = await query(`SELECT CONVERT(char(36), backup_set_uuid) AS backup_set_uuid, time_zone FROM msdb.dbo.backupset WHERE backup_set_uuid IN (${ids.map(literal).join(", ")});`).catch(() => undefined);
  if (!history || !complete(history) || history.columns.join(",").toLowerCase() !== "backup_set_uuid,time_zone") return sets;
  const offsets = new Map<string, string | null>();
  for (const [rawGuid, rawOffset] of history.rows) {
    const guid = backupGuid(rawGuid);
    if (!guid) continue;
    const offset = restoreTimeZone(rawOffset);
    offsets.set(guid, !offsets.has(guid) && offset !== undefined && /^-?\d+$/.test(offset) ? offset : null);
  }
  for (const set of sets) {
    if (set.timeZone === null && set.identity?.startsWith("guid:")) set.timeZone = offsets.get(set.identity.slice(5)) ?? null;
  }
  return sets;
}

export function readRestoreFiles(result: ResultRows): RestoreFile[] | undefined {
  if (!complete(result) || !result.rows.length) return undefined;
  const columns = result.columns.map((column) => column.toLowerCase());
  const logical = columns.indexOf("logicalname");
  const physical = columns.indexOf("physicalname");
  const files: RestoreFile[] = [];
  const typeColumn = columns.indexOf("type");
  const idColumn = columns.indexOf("uniqueid");
  const logicalNames = new Set<string>();
  for (const row of result.rows) {
    const logicalName = row[logical];
    const physicalName = row[physical];
    const type = row[typeColumn];
    if (typeof logicalName !== "string" || !logicalName.trim() || logicalName.includes("\0") || logicalNames.has(logicalName) || typeof physicalName !== "string" || !isServerPath(physicalName) || (type !== "D" && type !== "F" && type !== "S" && type !== "L")) return undefined;
    logicalNames.add(logicalName);
    const id = row[idColumn];
    files.push({ logicalName, physicalName, type, id: typeof id === "string" && id ? id.toLowerCase() : undefined });
  }
  return files;
}

export function readServerDrives(result: ResultRows): string[] {
  if (!complete(result) || result.columns[0]?.toLowerCase() !== "drive") return [];
  return result.rows.flatMap(([drive]) => (typeof drive === "string" && /^[a-z]:?$/i.test(drive.trim()) ? [`${drive.trim()[0]}:\\`] : []));
}

export function readServerDirectory(result: ResultRows, extensions: readonly string[] = []): { name: string; file: boolean }[] {
  const columns = result.columns.map((column) => column.toLowerCase());
  const nameIndex = columns.indexOf("subdirectory");
  const depthIndex = columns.indexOf("depth");
  const fileIndex = columns.indexOf("file");
  if (nameIndex < 0 || depthIndex < 0 || fileIndex < 0) throw new Error("Invalid SQL Server directory listing");
  return result.rows.flatMap((row) => {
    const name = row[nameIndex];
    const file = Number(row[fileIndex]) === 1;
    if (typeof name !== "string" || !name || /[\\/\0]/.test(name) || name === "." || name === ".." || Number(row[depthIndex]) !== 1 || (file && !matchesServerExtension(name, extensions))) return [];
    return [{ name, file }];
  });
}
