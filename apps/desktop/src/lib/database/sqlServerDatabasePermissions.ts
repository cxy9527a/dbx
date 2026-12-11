import { executeQuery } from "@/lib/backend/api";
import { formatError } from "@/lib/backend/errorUtils";
import type { QueryResult } from "@/types/database";
import { quoteSqlServerIdentifier as quote } from "./sqlServerLinkedServers";
import { validSqlServerSecurityName } from "./sqlServerSecurity";

export type DbPrincipalKind = "user" | "role";
export type DbPermissionScope = "database" | "schema" | "object" | "column";
export type DbPermissionTarget = { scope: DbPermissionScope; schema?: string; object?: string; column?: string };
export type DbPermissionAction = "grant" | "deny" | "grantOption" | "revoke";

type TargetIdentity = { schemaId: number | null; objectId: number | null; columnId: number | null; objectType: string | null; objectCreated: string | null };
export interface DbExplicitPermission {
  target: DbPermissionTarget;
  permission: string;
  state: "G" | "W" | "D" | "R";
  grantor: string | null;
  /** Catalog evidence, not an identifier supplied by the editor. */
  catalog?: TargetIdentity & { grantorId: number; grantorSid: string | null };
}
export interface DbPermissionSnapshot {
  database: string;
  databaseId: number;
  principal: string;
  principalId: number;
  kind: DbPrincipalKind;
  sid: string;
  /** Only explicit rows visible to the reading login, never an effective-permission list. */
  entries: DbExplicitPermission[];
  connectionId?: string;
  principalType?: string;
}

const common = ["SELECT", "INSERT", "UPDATE", "DELETE", "EXECUTE", "REFERENCES", "VIEW DEFINITION"];
const names = { database: ["CONNECT", ...common, "CREATE TABLE", "CREATE VIEW", "CREATE PROCEDURE", "CREATE FUNCTION"], schema: common, object: common, column: ["SELECT", "UPDATE", "REFERENCES", "UNMASK"] };
const unchangedStates: Record<DbPermissionAction, readonly DbExplicitPermission["state"][]> = { grant: ["G", "W"], grantOption: ["W"], deny: ["D"], revoke: ["R"] };
export function databasePermissionNames(scope: DbPermissionScope): readonly string[] {
  if (!Object.prototype.hasOwnProperty.call(names, scope)) throw new Error("Unsupported database permission scope");
  return [...names[scope]];
}

const literal = (s: string) => `N'${s.replaceAll("'", "''")}'`;
const validName = (v: unknown): v is string => typeof v === "string" && validSqlServerSecurityName(v);
const validSid = (v: unknown): v is string => typeof v === "string" && /^0x(?:[0-9a-f]{2}){1,85}$/i.test(v);
const validState = (v: unknown): v is DbExplicitPermission["state"] => v === "G" || v === "W" || v === "D" || v === "R";
const validType = (v: unknown, kind: DbPrincipalKind): v is string => typeof v === "string" && (kind === "role" ? v === "R" : kind === "user" && ["S", "U", "G", "E", "X"].includes(v));
const reserved = (name: string, id: number) => id <= 4 || /^(?:dbo|guest|sys|information_schema|public)$/i.test(name) || name.startsWith("##");
const sameTarget = (a: DbPermissionTarget, b: DbPermissionTarget) => a.scope === b.scope && a.schema === b.schema && a.object === b.object && a.column === b.column;
const sameIdentity = (a: TargetIdentity, b: TargetIdentity) => a.schemaId === b.schemaId && a.objectId === b.objectId && a.columnId === b.columnId && a.objectType === b.objectType && a.objectCreated === b.objectCreated;

function invalid(): never {
  throw new Error("Incomplete or inconsistent SQL Server permission metadata");
}
function int(value: unknown): number {
  if (typeof value !== "number" && !(typeof value === "string" && /^-?\d+$/.test(value))) return invalid();
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : invalid();
}
const parts = ["schema", "object", "column"] as const;
const depth = { database: 0, schema: 1, object: 2, column: 3 };
const columnObjectTypes = new Set(["U", "V", "IF", "TF", "FT", "ET", "S"]);
function checkTarget(target: DbPermissionTarget) {
  databasePermissionNames(target.scope);
  if (parts.some((key, i) => (i < depth[target.scope] ? !validName(target[key]) : target[key] !== undefined))) throw new Error("Invalid SQL Server permission target");
}
function checkSnapshot(connectionId: string, s: DbPermissionSnapshot) {
  if (s.connectionId !== undefined && s.connectionId !== connectionId) throw new Error("Permission snapshot belongs to another connection");
  if (
    !validName(s.database) ||
    !validName(s.principal) ||
    !validSid(s.sid) ||
    !Number.isSafeInteger(s.databaseId) ||
    s.databaseId <= 0 ||
    !Number.isSafeInteger(s.principalId) ||
    s.principalId < 0 ||
    !Array.isArray(s.entries) ||
    (s.kind !== "user" && s.kind !== "role") ||
    (s.principalType !== undefined && !validType(s.principalType, s.kind))
  )
    invalid();
}

type Fields = Record<string, string>;
type Row = Record<string, QueryResult["rows"][number][number]>;
const principalFields = { database_name: "DB_NAME()", database_id: "DB_ID()", principal_name: "p.name", principal_id: "p.principal_id", principal_type: "p.type", principal_sid: "CONVERT(varchar(172), p.sid, 1)", fixed_role: "CONVERT(int, p.is_fixed_role)" };
const targetFields = { schema_name: "s.name", schema_id: "s.schema_id", object_name: "o.name", object_id: "o.object_id", object_type: "RTRIM(o.type)", object_created: "CONVERT(varchar(23), o.create_date, 121)", column_name: "c.name", column_id: "c.column_id" };
const permissionFields = { class_id: "pe.class", major_id: "pe.major_id", minor_id: "pe.minor_id", permission_name: "pe.permission_name", permission_state: "pe.state", grantor_id: "pe.grantor_principal_id", grantor_name: "g.name", grantor_sid: "CONVERT(varchar(172), g.sid, 1)" };
const contextFields = { ...principalFields, ...targetFields };
const explicitFields = { ...contextFields, ...permissionFields };
const grantorJoin = "LEFT JOIN sys.database_principals AS g ON g.principal_id = pe.grantor_principal_id";
const principalFrom = (name: string, asUser = false) => `FROM (SELECT 1 AS n) AS anchor\nLEFT JOIN sys.database_principals AS p ON p.name = ${literal(name)}${asUser ? " AND p.principal_id = USER_ID()" : ""}`;
function select(fields: Fields, from: string) {
  return `SELECT ${Object.entries(fields)
    .map(([key, expr]) => `${expr} AS ${key}`)
    .join(",\n       ")},\n       COUNT_BIG(*) OVER () AS result_count\n${from}`;
}
async function catalog(connectionId: string, database: string, fields: Fields, sql: string): Promise<Row[]> {
  const r = await executeQuery(connectionId, database, sql, undefined, undefined, { maxRows: 10000 });
  if (r?.error || r?.execution_error) throw new Error(r.error ? formatError(r.error) : "SQL Server permission query failed");
  if (r?.truncated || r?.has_more || r?.page_has_more || r?.large_value_cells?.length) throw new Error("SQL Server permission result is truncated");
  const keys = Object.keys(fields);
  const columns = [...keys, "result_count"];
  if (!r || !Array.isArray(r.columns) || r.columns.length !== columns.length || columns.some((key, i) => r.columns[i] !== key) || !Array.isArray(r.rows) || !r.rows.length) invalid();
  return r.rows.map((row) => {
    if (!Array.isArray(row) || row.length !== columns.length || int(row[keys.length]) !== r.rows.length) invalid();
    return Object.fromEntries(keys.map((key, i) => [key, row[i]]));
  });
}

function principal(row: Row, database: string, name: string, kind: DbPrincipalKind) {
  if (row.database_name !== database) throw new Error("SQL Server database context changed");
  if (row.principal_name !== name || !validType(row.principal_type, kind)) throw new Error("Database principal is missing, hidden or of the wrong kind");
  const databaseId = int(row.database_id),
    principalId = int(row.principal_id),
    fixed = int(row.fixed_role);
  if (databaseId <= 0 || principalId < 0 || !validSid(row.principal_sid) || (fixed !== 0 && fixed !== 1)) invalid();
  return { database, databaseId, principal: name, principalId, sid: row.principal_sid, kind, principalType: row.principal_type };
}
function verifyPrincipal(row: Row, snapshot: DbPermissionSnapshot) {
  const p = principal(row, snapshot.database, snapshot.principal, snapshot.kind);
  if (p.databaseId !== snapshot.databaseId || p.principalId !== snapshot.principalId || p.sid !== snapshot.sid || (snapshot.principalType !== undefined && snapshot.principalType !== p.principalType)) throw new Error("Database or principal identity changed; refresh permissions");
  return p;
}
function targetInfo(row: Row, scope: DbPermissionScope) {
  const target: DbPermissionTarget = { scope };
  const identity: TargetIdentity = { schemaId: null, objectId: null, columnId: null, objectType: null, objectCreated: null };
  for (const [i, key] of parts.entries()) {
    const name = row[`${key}_name`],
      id = row[`${key}_id`];
    if (i < depth[scope]) {
      if (!validName(name) || id === null) throw new Error("Permission target is missing or its name is not visible");
      const n = int(id);
      if (key === "object" ? n === 0 : n <= 0) invalid();
      target[key] = name;
      identity[`${key}Id`] = n;
    } else if (name !== null || id !== null) invalid();
  }
  if (identity.objectId !== null) {
    if (typeof row.object_type !== "string" || !/^[A-Z]{1,2}$/.test(row.object_type) || typeof row.object_created !== "string" || !/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}$/.test(row.object_created)) invalid();
    identity.objectType = row.object_type;
    identity.objectCreated = row.object_created;
  } else if (row.object_type !== null || row.object_created !== null) invalid();
  return { target, identity };
}
function classId(scope: DbPermissionScope) {
  return scope === "database" ? 0 : scope === "schema" ? 3 : 1;
}
function explicit(row: Row, target: DbPermissionTarget, identity: TargetIdentity): DbExplicitPermission | null {
  if (row.class_id === null) {
    if (Object.keys(permissionFields).some((key) => row[key] !== null)) invalid();
    return null;
  }
  const { scope } = target;
  if (int(row.class_id) !== classId(scope) || int(row.major_id) !== (identity.objectId ?? identity.schemaId ?? 0) || int(row.minor_id) !== (identity.columnId ?? 0) || !validName(row.permission_name) || !validState(row.permission_state) || (row.permission_state === "R" && scope !== "column"))
    invalid();
  const grantorId = int(row.grantor_id);
  if (grantorId < 0 || (row.grantor_name !== null && !validName(row.grantor_name)) || (row.grantor_sid !== null && (!validSid(row.grantor_sid) || row.grantor_name === null))) invalid();
  return { target, permission: row.permission_name, state: row.permission_state, grantor: row.grantor_name, catalog: { ...identity, grantorId, grantorSid: row.grantor_sid } };
}

export async function readDatabasePermissions(connectionId: string, database: string, kind: DbPrincipalKind, name: string): Promise<DbPermissionSnapshot> {
  if (!validName(database) || !validName(name) || (kind !== "user" && kind !== "role")) throw new Error("Invalid database or principal");
  // all_objects/all_columns also resolve visible system objects (negative major_id).
  const from = `${principalFrom(name)}
LEFT JOIN sys.database_permissions AS pe ON pe.grantee_principal_id = p.principal_id AND pe.class IN (0, 1, 3)
LEFT JOIN sys.all_objects AS o ON pe.class = 1 AND o.object_id = pe.major_id
LEFT JOIN sys.schemas AS s ON s.schema_id = CASE pe.class WHEN 3 THEN pe.major_id WHEN 1 THEN o.schema_id END
LEFT JOIN sys.all_columns AS c ON c.object_id = o.object_id AND c.column_id = pe.minor_id
${grantorJoin}`;
  const rows = await catalog(connectionId, database, explicitFields, `${select(explicitFields, from)}\nORDER BY pe.class, pe.major_id, pe.minor_id, pe.permission_name, pe.grantor_principal_id;`);
  const snapshot: DbPermissionSnapshot = { ...principal(rows[0], database, name, kind), connectionId, entries: [] };
  const seen = new Set<string>();
  for (const row of rows) {
    verifyPrincipal(row, snapshot);
    if (row.fixed_role !== rows[0].fixed_role) invalid();
    const cls = row.class_id === null ? null : int(row.class_id);
    const scope = cls === null || cls === 0 ? "database" : cls === 3 ? "schema" : cls === 1 ? (int(row.minor_id) === 0 ? "object" : "column") : invalid();
    const { target, identity } = targetInfo(row, scope);
    const entry = explicit(row, target, identity);
    if (!entry) {
      if (rows.length !== 1) invalid();
    } else {
      const key = JSON.stringify([cls, int(row.major_id), int(row.minor_id), entry.permission, entry.catalog!.grantorId]);
      if (seen.has(key)) invalid();
      seen.add(key);
      snapshot.entries.push(entry);
    }
  }
  return snapshot;
}

function targetFrom(name: string, t: DbPermissionTarget, asUser = false) {
  const system = t.schema === "sys" || t.schema === "INFORMATION_SCHEMA";
  const byName = (field: string, value?: string) => (value === undefined ? "1 = 0" : `${field} = ${literal(value)}`);
  return `${principalFrom(name, asUser)}
LEFT JOIN sys.schemas AS s ON ${byName("s.name", t.schema)}
LEFT JOIN sys.${system ? "all_objects" : "objects"} AS o ON o.schema_id = s.schema_id AND ${byName("o.name", t.object)}
LEFT JOIN sys.${system ? "all_columns" : "columns"} AS c ON c.object_id = o.object_id AND ${byName("c.name", t.column)}`;
}
function securable(t: DbPermissionTarget, requireSysname = false): [string, string] {
  if (t.scope === "database") return ["NULL", "DATABASE"];
  const name = t.object === undefined ? quote(t.schema!) : `${quote(t.schema!)}.${quote(t.object)}`;
  // The permission functions take sysname. Never evaluate a truncated multipart name.
  if (requireSysname && name.length > 128) throw new Error("SQL Server permission function cannot safely resolve this qualified name");
  return [literal(name), t.scope === "schema" ? "SCHEMA" : "OBJECT"];
}
function metadataVisible(nameSql: string, cls: string) {
  const permission = `CASE WHEN EXISTS (SELECT 1 FROM sys.fn_builtin_permissions(N'${cls}') WHERE permission_name = N'VIEW SECURITY DEFINITION') THEN N'VIEW SECURITY DEFINITION' ELSE N'VIEW DEFINITION' END`;
  const lengthCheck = nameSql === "NULL" ? "" : `DATALENGTH(${nameSql}) <= 256 AND `;
  return `(${lengthCheck}HAS_PERMS_BY_NAME(${nameSql}, N'${cls}', ${permission}) = 1)`;
}
function canInspect(t: DbPermissionTarget, kind: DbPrincipalKind) {
  // A database-level grant alone does not rule out a narrower metadata DENY.
  const checks = [metadataVisible("NULL", "DATABASE"), metadataVisible("QUOTENAME(p.name)", kind === "role" ? "ROLE" : "USER")];
  if (t.scope !== "database") checks.push(metadataVisible(...securable(t)));
  return `CASE WHEN USER_ID() = 1 OR (${checks.join(" AND ")}) THEN 1 ELSE 0 END`;
}
async function inspect(connectionId: string, s: DbPermissionSnapshot, t: DbPermissionTarget, permission?: string) {
  let from = targetFrom(s.principal, t);
  let fields: Fields;
  if (permission !== undefined) {
    fields = { ...explicitFields, caller_id: "USER_ID()", caller_sid: "(SELECT CONVERT(varchar(172), caller.sid, 1) FROM sys.database_principals AS caller WHERE caller.principal_id = USER_ID())", can_inspect: canInspect(t, s.kind) };
    const major = t.scope === "database" ? "0" : t.scope === "schema" ? "s.schema_id" : "o.object_id";
    from += `\nLEFT JOIN sys.database_permissions AS pe ON pe.grantee_principal_id = p.principal_id AND pe.class = ${classId(t.scope)} AND pe.major_id = ${major} AND pe.minor_id = ${t.scope === "column" ? "c.column_id" : "0"} AND pe.permission_name = ${literal(permission)}\n${grantorJoin}`;
  } else {
    fields = { ...contextFields, can_impersonate: "CASE WHEN p.principal_id = USER_ID() OR (DATALENGTH(QUOTENAME(p.name)) <= 256 AND HAS_PERMS_BY_NAME(QUOTENAME(p.name), N'USER', N'IMPERSONATE') = 1) THEN 1 ELSE 0 END" };
  }
  const sql = select(fields, from);
  const rows = await catalog(connectionId, s.database, fields, permission === undefined ? sql : `${sql}\nORDER BY pe.grantor_principal_id;`);
  if (permission === undefined && rows.length !== 1) throw new Error("Ambiguous permission target");
  const row = rows[0];
  const p = verifyPrincipal(row, s);
  if (reserved(p.principal, p.principalId) || int(row.fixed_role) !== 0) throw new Error("Reserved database principal or fixed role");
  const { target, identity } = targetInfo(row, t.scope);
  if (!sameTarget(target, t)) throw new Error("SQL Server permission target name changed");
  const shared = Object.keys(fields).filter((key) => !(key in permissionFields));
  if (rows.some((r) => shared.some((key) => r[key] !== row[key]))) invalid();
  const entries = s.entries.filter((entry) => sameTarget(entry.target, target));
  if (entries.some((entry) => entry.catalog && !sameIdentity(entry.catalog, identity))) throw new Error("Permission target identity changed; refresh permissions");
  return { sql, row, rows, shared, identity, entries };
}

function ddlTarget(t: DbPermissionTarget) {
  if (t.scope === "database") return "";
  if (t.scope === "schema") return ` ON SCHEMA::${quote(t.schema!)}`;
  return ` ON OBJECT::${quote(t.schema!)}.${quote(t.object!)}${t.scope === "column" ? ` (${quote(t.column!)})` : ""}`;
}
function expectedRow(row: Row, keys: string[]) {
  return keys
    .map((key) => {
      const value = row[key];
      const field = `observed.${key}`;
      if (value === null) return `${field} IS NULL`;
      // sysname comparisons must also detect case/accent-only renames and trailing spaces.
      if (key.endsWith("_name") && validName(value)) return `CONVERT(varbinary(256), ${field}) = CONVERT(varbinary(256), ${literal(value)})`;
      return `${field} = ${typeof value === "string" ? literal(value) : int(value)}`;
    })
    .join("\n    AND ");
}

function catalogGuard(sql: string, rows: Row[], shared: string[], detail: string[] = []) {
  const n = rows.length;
  const counts = detail.length ? rows.map((r) => `COUNT_BIG(CASE WHEN ${expectedRow(r, detail)} THEN 1 END) = 1`) : [];
  return `IF NOT EXISTS (
  SELECT 1 FROM (
${sql}
  ) AS observed
  WHERE observed.result_count = ${n}
    AND ${expectedRow(rows[0], shared)}
  HAVING ${[`COUNT_BIG(*) = ${n}`, ...counts].join("\n    AND ")}
)
BEGIN
  RAISERROR(N'Database, principal, target, visibility or permission changed. Refresh permissions.', 16, 1);
  RETURN;
END;`;
}

async function inspectAcl(connectionId: string, snapshot: DbPermissionSnapshot, target: DbPermissionTarget, permission: string) {
  const { sql, row, rows, shared, identity, entries } = await inspect(connectionId, snapshot, target, permission);
  if (int(row.can_inspect) !== 1) throw new Error("Insufficient metadata visibility to verify all grantors");
  const callerId = int(row.caller_id);
  if (callerId <= 0 || !validSid(row.caller_sid)) invalid();
  if (identity.objectType) {
    const hasColumns = columnObjectTypes.has(identity.objectType);
    if ((target.scope === "column" && !hasColumns) || (hasColumns && permission === "EXECUTE")) throw new Error("This permission does not apply to the selected object type");
    if (["P", "PC", "X", "FN", "FS", "AF"].includes(identity.objectType) && ["SELECT", "INSERT", "UPDATE", "DELETE"].includes(permission)) throw new Error("This data permission does not apply to the selected routine");
  }
  const previous = entries.filter((entry) => entry.permission === permission);
  const grants = new Map<string, DbExplicitPermission>();
  const ids = new Set<number>();
  for (const row of rows) {
    const entry = explicit(row, target, identity);
    if (!entry) {
      if (rows.length !== 1) invalid();
      continue;
    }
    if (!entry.grantor || !entry.catalog?.grantorSid) throw new Error("Permission grantor identity is hidden");
    if (entry.permission !== permission || grants.has(entry.grantor) || ids.has(entry.catalog.grantorId)) invalid();
    grants.set(entry.grantor, entry);
    ids.add(entry.catalog.grantorId);
  }
  const unchanged =
    previous.length === grants.size &&
    new Set(previous.map((e) => e.grantor)).size === grants.size &&
    previous.every((prior) => {
      const actual = prior.grantor && grants.get(prior.grantor);
      return actual && actual.state === prior.state && (!prior.catalog || (actual.catalog!.grantorId === prior.catalog.grantorId && actual.catalog!.grantorSid === prior.catalog.grantorSid));
    });
  if (!unchanged) throw new Error("Explicit permission or grantor changed. Refresh permissions.");
  return { grants, identity, callerId, callerSid: row.caller_sid, guard: catalogGuard(sql, rows, shared, Object.keys(permissionFields)) };
}
function pickGrant(grants: Map<string, DbExplicitPermission>, grantor?: string | null) {
  if (grantor != null && !grants.has(grantor)) throw new Error("Cannot substitute the permission grantor");
  if (grantor == null && grants.size > 1) throw new Error("Multiple grantors. Select the original grantor.");
  return grantor == null ? grants.values().next().value : grants.get(grantor);
}

/** Read-only preflight. The caller previews and submits the returned batch verbatim, in snapshot.database. */
export async function prepareDatabasePermission(connectionId: string, snapshot: DbPermissionSnapshot, target: DbPermissionTarget, permission: string, action: DbPermissionAction, grantor?: string | null): Promise<string> {
  const s = { ...snapshot },
    t = { ...target };
  checkSnapshot(connectionId, s);
  checkTarget(t);
  if (reserved(s.principal, s.principalId)) throw new Error("Reserved database principal");
  if (!databasePermissionNames(t.scope).includes(permission) || !Object.prototype.hasOwnProperty.call(unchangedStates, action) || (grantor != null && !validName(grantor))) throw new Error("Unsupported permission, action or grantor");
  const targetAcl = await inspectAcl(connectionId, s, t, permission);
  let source = targetAcl;
  let guard = targetAcl.guard;
  // REVOKE on a column with no entry can create an R exception to a direct object permission.
  if (action === "revoke" && t.scope === "column" && !targetAcl.grants.size) {
    source = await inspectAcl(connectionId, s, { scope: "object", schema: t.schema, object: t.object }, permission);
    if (!sameIdentity(source.identity, { ...targetAcl.identity, columnId: null }) || source.callerId !== targetAcl.callerId || source.callerSid !== targetAcl.callerSid) invalid();
    guard += `\n${source.guard}`;
  }
  const current = pickGrant(source.grants, grantor);
  if (current ? unchangedStates[action].includes(current.state) : action === "revoke") throw new Error("No matching explicit permission change");
  const verb = action === "revoke" ? "REVOKE" : action === "deny" ? "DENY" : "GRANT";
  const as = current?.grantor && (current.catalog!.grantorId !== source.callerId || source.grants.size > 1) ? ` AS ${quote(current.grantor)}` : "";
  const ddl = `${verb} ${permission}${ddlTarget(t)} ${action === "revoke" ? "FROM" : "TO"} ${quote(s.principal)}${action === "grantOption" ? " WITH GRANT OPTION" : ""}${as};`;
  // Keep the checked catalog range stable through the DDL. Scope SET options to sp_executesql.
  const batch = `SET TRANSACTION ISOLATION LEVEL SERIALIZABLE;
IF @own = 1
BEGIN
  SET IMPLICIT_TRANSACTIONS OFF;
  SET XACT_ABORT ON;
  BEGIN TRANSACTION;
END;
${guard}
${ddl}
IF @own = 1 COMMIT TRANSACTION;`;
  return `DECLARE @own bit;
SET @own = CASE WHEN @@TRANCOUNT = 0 THEN 1 ELSE 0 END;
BEGIN TRY
  EXEC sys.sp_executesql ${literal(batch)}, N'@own bit', @own;
END TRY
BEGIN CATCH
  DECLARE @error_number int, @error_message nvarchar(2048);
  SELECT @error_number = ERROR_NUMBER(), @error_message = ERROR_MESSAGE();
  IF @own = 1 AND XACT_STATE() <> 0 ROLLBACK TRANSACTION;
  RAISERROR(N'SQL Server %d: %s', 16, 1, @error_number, @error_message);
  RETURN;
END CATCH;`;
}

export async function readEffectiveDatabasePermissions(connectionId: string, snapshot: DbPermissionSnapshot, target: DbPermissionTarget): Promise<string[]> {
  const s = { ...snapshot },
    t = { ...target };
  checkSnapshot(connectionId, s);
  checkTarget(t);
  if (s.kind !== "user" || reserved(s.principal, s.principalId)) throw new Error("Effective permissions require an impersonable business user, not a role or reserved principal");
  const context = await inspect(connectionId, s, t);
  const { row, identity } = context;
  if (!["S", "U", "E"].includes(String(row.principal_type)) || int(row.can_impersonate) !== 1) throw new Error("Cannot impersonate the selected database user");
  const [name, cls] = securable(t, true);
  let from = targetFrom(s.principal, t, true);
  let fields: Fields;
  if (t.scope === "column") {
    from += `\nCROSS JOIN (SELECT N'SELECT' AS permission_name UNION ALL SELECT N'UPDATE' UNION ALL SELECT N'REFERENCES'\n  UNION ALL SELECT permission_name FROM sys.fn_builtin_permissions(N'OBJECT') WHERE permission_name = N'UNMASK') AS f`;
    fields = { ...contextFields, permission_name: "f.permission_name", allowed: `HAS_PERMS_BY_NAME(${name}, N'OBJECT', f.permission_name, ${literal(t.column!)}, N'COLUMN')` };
  } else {
    from += `\nOUTER APPLY (SELECT m.permission_name, 1 AS reported FROM sys.fn_my_permissions(${name}, N'${cls}') AS m WHERE m.subentity_name IS NULL OR DATALENGTH(m.subentity_name) = 0) AS f`;
    fields = { ...contextFields, permission_name: "f.permission_name", reported: "f.reported", target_known: `HAS_PERMS_BY_NAME(${name}, N'${cls}', N'ANY')` };
  }
  // EXEC(string) AS USER scopes the security token to the inner read, including error/cancellation paths.
  const sql = `${catalogGuard(context.sql, context.rows, context.shared)}\nEXEC(${literal(select(fields, from))}) AS USER = ${literal(s.principal)};`;
  const rows = await catalog(connectionId, s.database, fields, sql);
  const seen = new Set<string>(),
    effective: string[] = [];
  for (const r of rows) {
    verifyPrincipal(r, { ...s, principalType: String(row.principal_type) });
    const resolved = targetInfo(r, t.scope);
    if (int(r.fixed_role) !== 0 || !sameTarget(t, resolved.target) || !sameIdentity(identity, resolved.identity)) throw new Error("Effective permission target changed or is not visible to this user");
    if (t.scope !== "column") {
      if (r.target_known === null || ![0, 1].includes(int(r.target_known))) throw new Error("Effective permission target is unknown");
      if (r.reported === null && r.permission_name === null && rows.length === 1) continue;
      if (int(r.reported) !== 1 || int(r.target_known) !== 1) invalid();
    }
    const perm = r.permission_name;
    if (!validName(perm) || seen.has(perm)) invalid();
    seen.add(perm);
    if (t.scope === "column") {
      if (!names.column.includes(perm) || r.allowed === null || ![0, 1].includes(int(r.allowed))) throw new Error("Unknown effective column permission");
      if (int(r.allowed) === 0) continue;
    }
    effective.push(perm);
  }
  if (t.scope === "column" && ["SELECT", "UPDATE", "REFERENCES"].some((perm) => !seen.has(perm))) invalid();
  return effective.sort();
}
