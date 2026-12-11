import type { QueryResult } from "@/types/database";
import { formatError } from "@/lib/backend/errorUtils";
import { quoteSqlServerIdentifier } from "./sqlServerLinkedServers";

type Principal = { name: string; id: number; sid: string | null };
export interface SqlServerDatabaseUser extends Principal {
  typeDesc: string;
  authentication: string;
  defaultSchema: string;
  createDate: string;
}
export interface SqlServerDatabaseRole extends Principal {
  isFixed: boolean;
  memberCount: number;
}
export interface SqlServerRoleMember {
  role: string;
  member: string;
}
export type SqlServerAvailableLogin = Principal;
export interface DatabaseUserContext {
  database: string;
  id: number;
  writable: boolean;
  major: number;
}

const reservedUsers = new Set(["dbo", "guest", "sys", "information_schema", "public"]);
const literal = (name: string) => `N'${name.replaceAll("'", "''")}'`;
export const databasePrincipalChanged = "DBX_DATABASE_PRINCIPAL_CHANGED";
const incomplete = () => new Error("Incomplete SQL Server database principal catalog");
const validName = (value: unknown): value is string => typeof value === "string" && !!value.trim() && value.length <= 128 && !/\p{Cc}/u.test(value);
const validSid = (sid: unknown): sid is string => typeof sid === "string" && /^0x(?:[\da-f]{2}){1,85}$/i.test(sid);

function number(value: unknown): number {
  if ((typeof value !== "number" && (typeof value !== "string" || !/^\d+$/.test(value))) || !Number.isSafeInteger(Number(value)) || Number(value) < 0 || Number(value) > 2147483647) throw incomplete();
  return Number(value);
}

function catalogRows(result: QueryResult, columns: string[]) {
  if (result.error) throw new Error(formatError(result.error));
  if (result.execution_error || result.truncated || result.has_more || result.columns.map((name) => name.toLowerCase()).join(",") !== columns.join(",") || result.rows.some((row) => row.length !== columns.length)) throw incomplete();
  return result.rows;
}

function principal(name: unknown, rawId: unknown, sid: unknown): Principal {
  const id = number(rawId);
  if (!id || !validName(name) || (sid !== null && !validSid(sid))) throw incomplete();
  return { name, id, sid: sid?.toLowerCase() ?? null };
}

export const databaseUserContextSql = `SELECT DB_NAME() AS database_name, DB_ID() AS database_id, CONVERT(nvarchar(60), DATABASEPROPERTYEX(DB_NAME(), 'Updateability')) AS updateability, CONVERT(varchar(128), SERVERPROPERTY('ProductVersion')) AS version;`;

export function readDatabaseUserContext(result: QueryResult, database: string): DatabaseUserContext {
  const rows = catalogRows(result, ["database_name", "database_id", "updateability", "version"]);
  if (rows.length !== 1) throw incomplete();
  const [name, rawId, updateability, version] = rows[0];
  const id = number(rawId);
  if (!id || name !== database || !validName(database) || (updateability !== "READ_WRITE" && updateability !== "READ_ONLY") || typeof version !== "string" || !/^\d+\./.test(version)) throw incomplete();
  return { database, id, writable: updateability === "READ_WRITE", major: number(version.split(".")[0]) };
}

export function sqlServerDatabaseUsersSql(major = 11): string {
  const authentication = major >= 11 ? "ISNULL(dp.authentication_type_desc, N'')" : "N''";
  return `SELECT dp.name, dp.type_desc, ${authentication} AS authentication, ISNULL(dp.default_schema_name, N'') AS default_schema,
  CONVERT(varchar(23), dp.create_date, 121) AS create_date, dp.principal_id, CONVERT(varchar(172), dp.sid, 1) AS sid
FROM sys.database_principals AS dp
WHERE dp.type IN ('S', 'U', 'G', 'E', 'X') AND dp.principal_id > 4
ORDER BY dp.name;`;
}

export function sqlServerDatabaseRolesSql(): string {
  return `SELECT r.name, r.is_fixed_role, COUNT(m.member_principal_id) AS member_count, r.principal_id, CONVERT(varchar(172), r.sid, 1) AS sid
FROM sys.database_principals AS r LEFT JOIN sys.database_role_members AS m ON m.role_principal_id = r.principal_id
WHERE r.type = 'R' AND r.name <> N'public' GROUP BY r.name, r.is_fixed_role, r.principal_id, r.sid ORDER BY r.name;`;
}

export function sqlServerDatabaseRoleMembersSql(): string {
  return `SELECT r.name AS role_name, u.name AS member_name
FROM sys.database_role_members AS m JOIN sys.database_principals AS r ON r.principal_id = m.role_principal_id
JOIN sys.database_principals AS u ON u.principal_id = m.member_principal_id WHERE r.name <> N'public' ORDER BY r.name, u.name;`;
}

export function sqlServerAvailableLoginsSql(): string {
  return `SELECT sp.name, sp.principal_id, CONVERT(varchar(172), sp.sid, 1) AS sid FROM sys.server_principals AS sp
WHERE sp.type IN ('S', 'U', 'G') AND sp.name <> N'sa' AND sp.is_disabled = 0
AND NOT EXISTS (SELECT 1 FROM sys.database_principals AS dp WHERE dp.sid = sp.sid AND dp.type IN ('S', 'U', 'G')) ORDER BY sp.name;`;
}

export function parseSqlServerDatabaseUsers(result: QueryResult): SqlServerDatabaseUser[] {
  return catalogRows(result, ["name", "type_desc", "authentication", "default_schema", "create_date", "principal_id", "sid"]).map(([name, typeDesc, authentication, defaultSchema, createDate, id, sid]) => {
    if (typeof typeDesc !== "string" || typeof authentication !== "string" || typeof defaultSchema !== "string" || typeof createDate !== "string") throw incomplete();
    return { ...principal(name, id, sid), typeDesc, authentication, defaultSchema, createDate };
  });
}

export function parseSqlServerDatabaseRoles(result: QueryResult): SqlServerDatabaseRole[] {
  return catalogRows(result, ["name", "is_fixed_role", "member_count", "principal_id", "sid"]).map(([name, fixed, count, id, sid]) => {
    if (![true, false, 1, 0, "1", "0"].some((value) => value === fixed)) throw incomplete();
    return { ...principal(name, id, sid), isFixed: fixed === true || fixed === 1 || fixed === "1", memberCount: number(count) };
  });
}

export function parseSqlServerRoleMembers(result: QueryResult): SqlServerRoleMember[] {
  return catalogRows(result, ["role_name", "member_name"]).map(([role, member]) => {
    if (!validName(role) || !validName(member)) throw incomplete();
    return { role, member };
  });
}

export function parseSqlServerAvailableLogins(result: QueryResult): SqlServerAvailableLogin[] {
  return catalogRows(result, ["name", "principal_id", "sid"]).map(([name, id, sid]) => principal(name, id, sid));
}

function userIdentifier(name: string): string | null {
  return validName(name) && !reservedUsers.has(name.trim().toLowerCase()) ? quoteSqlServerIdentifier(name) : null;
}

function roleIdentifier(name: string): string | null {
  return validName(name) && name.trim().toLowerCase() !== "public" ? quoteSqlServerIdentifier(name) : null;
}

export function buildCreateSqlServerUserSql(options: { user: string; login?: string | null }): string | null {
  const user = userIdentifier(options.user);
  if (!user) return null;
  if (options.login == null) return `CREATE USER ${user} WITHOUT LOGIN;`;
  return validName(options.login) ? `CREATE USER ${user} FOR LOGIN ${quoteSqlServerIdentifier(options.login)};` : null;
}

export function buildDropSqlServerUserSql(user: string): string | null {
  const identifier = userIdentifier(user);
  return identifier ? `DROP USER ${identifier};` : null;
}

function roleMemberSql(role: string, user: string, add: boolean, major: number): string | null {
  const r = roleIdentifier(role),
    u = userIdentifier(user);
  if (!r || !u) return null;
  if (major >= 11) return `ALTER ROLE ${r} ${add ? "ADD" : "DROP"} MEMBER ${u};`;
  return `DECLARE @result int; EXEC @result = sys.${add ? "sp_addrolemember" : "sp_droprolemember"} @rolename = ${literal(role)}, @membername = ${literal(user)};\nIF @result <> 0 RAISERROR(N'Role membership change failed', 16, 1);`;
}

export function buildAddSqlServerRoleMemberSql(role: string, user: string, major = 11): string | null {
  return roleMemberSql(role, user, true, major);
}

export function buildDropSqlServerRoleMemberSql(role: string, user: string, major = 11): string | null {
  return roleMemberSql(role, user, false, major);
}

export function guardDatabasePrincipalChange(context: DatabaseUserContext, statement: string, user?: SqlServerDatabaseUser, role?: SqlServerDatabaseRole, login?: SqlServerAvailableLogin, wasMember?: boolean): string {
  if (!context.writable || !validName(context.database) || number(context.id) === 0) throw incomplete();
  const changed = [`DB_ID() <> ${context.id}`, `DB_NAME() <> ${literal(context.database)}`, `ISNULL(CONVERT(nvarchar(60), DATABASEPROPERTYEX(DB_NAME(), 'Updateability')), N'') <> N'READ_WRITE'`];
  for (const [item, catalog, predicate] of [
    [user, "sys.database_principals", "type IN ('S','U','G','E','X') AND principal_id > 4"],
    [role, "sys.database_principals", "type = 'R'"],
    [login, "sys.server_principals", "type IN ('S','U','G') AND is_disabled = 0"],
  ] as const) {
    if (!item) continue;
    if (!validName(item.name) || !number(item.id) || !validSid(item.sid)) throw incomplete();
    changed.push(`NOT EXISTS (SELECT 1 FROM ${catalog} WHERE principal_id = ${item.id} AND name = ${literal(item.name)} AND sid = ${item.sid} AND ${predicate})`);
  }
  if (user && role && wasMember !== undefined) changed.push(`${wasMember ? "NOT " : ""}EXISTS (SELECT 1 FROM sys.database_role_members WHERE role_principal_id = ${role.id} AND member_principal_id = ${user.id})`);
  return `IF ${changed.join("\n   OR ")}\nBEGIN\n  RAISERROR(N'${databasePrincipalChanged}', 16, 1);\n  RETURN;\nEND;\n${statement}`;
}

export function rolesForSqlServerUser(members: readonly SqlServerRoleMember[], user: string): string[] {
  return members.filter((member) => member.member === user).map((member) => member.role);
}
