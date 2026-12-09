import * as api from "@/lib/backend/api";
import { formatError } from "@/lib/backend/errorUtils";
import { SQLSERVER_LEGACY_COMPATIBILITY_DRIVER_KEY } from "@/lib/connection/sqlServerLegacyCompatibility";
import type { ConnectionConfig, QueryResult } from "@/types/database";

export type SqlServerSecurityKind = "login" | "role";

export interface SqlServerSecuritySource {
  connectionId: string;
  kind: SqlServerSecurityKind;
  principal?: { id: number; name: string };
}

export interface SqlServerPrincipal {
  id: number;
  name: string;
  type: string;
  typeDescription: string;
  disabled: boolean;
  fixed: boolean;
  protected: boolean;
  defaultDatabase: string;
  defaultLanguage: string;
  checkPolicy: boolean;
  checkExpiration: boolean;
  owner: string;
  locked: boolean | null;
}

export type SqlServerConnectAction = "grant" | "deny" | "revoke";
export type SqlServerPermissionAction = SqlServerConnectAction | "grantOption";
export type SqlServerPermissionTarget = "server" | "login" | "role" | "endpoint" | "availabilityGroup";
export interface SqlServerPermissionChange {
  target: SqlServerPermissionTarget;
  targetName?: string;
  permission: string;
  action: SqlServerPermissionAction;
  grantor?: string;
}

export interface SqlServerExplicitPermission extends SqlServerPermissionChange {
  grantor: string;
  targetId: number;
}

export interface SqlServerMembershipChange {
  name: string;
  add: boolean;
}

export interface SqlServerMappingChange {
  database: string;
  user: string;
  action: "keep" | "create" | "drop";
  defaultSchema?: string;
  roles?: SqlServerMembershipChange[];
}

export interface SqlServerLoginChange {
  kind: "saveLogin";
  name: string;
  principalId?: number;
  password?: string;
  oldPassword?: string;
  mustChange?: boolean;
  defaultDatabase?: string;
  defaultLanguage?: string;
  policy?: { checkPolicy: boolean; checkExpiration: boolean };
  enabled?: boolean;
  connect?: SqlServerConnectAction;
  connectGrantor?: string;
  roles?: SqlServerMembershipChange[];
  mappings?: SqlServerMappingChange[];
  permissions?: SqlServerPermissionChange[];
}

export type SqlServerSecurityChange = SqlServerLoginChange | { kind: "dropLogin" | "dropRole"; name: string; principalId: number } | { kind: "saveRole"; name: string; principalId?: number; members?: SqlServerMembershipChange[] };

export type SqlServerSecurityOutcome = { status: "applied" | "encryptionRequired" | "unknown" } | { status: "rejected"; reason?: string } | { status: "serverError"; code: number };

type Cell = QueryResult["rows"][number][number] | undefined;
const text = (value: Cell) => (typeof value === "string" ? value : "");
const bit = (value: Cell) => value === true || value === 1 || value === "1";
const literal = (value: string) => `N'${value.replace(/'/g, "''")}'`;
const master = "master";
const permissionClasses: Record<SqlServerPermissionTarget, string> = { server: "SERVER", login: "LOGIN", role: "SERVER ROLE", endpoint: "ENDPOINT", availabilityGroup: "AVAILABILITY GROUP" };
const permissionStates: Record<string, SqlServerPermissionAction> = { G: "grant", W: "grantOption", D: "deny", R: "revoke" };

export function supportsSqlServerSecurity(connection: Pick<ConnectionConfig, "db_type" | "driver_profile"> | undefined): boolean {
  return connection?.db_type === "sqlserver" && connection.driver_profile?.trim().toLowerCase() !== SQLSERVER_LEGACY_COMPATIBILITY_DRIVER_KEY;
}

export function validSqlServerSecurityName(name: string): boolean {
  return name.trim().length > 0 && name.length <= 128 && !/\p{Cc}/u.test(name);
}

export function validSqlServerLoginPassword(password: string): boolean {
  return password.length > 0 && password.length <= 128 && !password.includes("\0") && !/[\r\n']/u.test(password);
}

export function changedSqlServerMemberships(available: readonly string[], original: readonly string[], selected: readonly string[]): SqlServerMembershipChange[] {
  const before = new Set(original);
  const after = new Set(selected);
  return available.flatMap((name) => (before.has(name) === after.has(name) ? [] : [{ name, add: after.has(name) }]));
}

export function sqlServerPermissionKey(permission: Pick<SqlServerPermissionChange, "target" | "targetName" | "permission">): string {
  return JSON.stringify([permission.target, permission.targetName ?? "", permission.permission]);
}

async function catalog(connectionId: string, sql: string, database = master): Promise<QueryResult["rows"]> {
  const result = await api.executeQuery(connectionId, database, sql, undefined, undefined, { maxRows: 10000 });
  if (result.execution_error || result.error) throw new Error(result.error ? formatError(result.error) : "SQL Server metadata query failed");
  if (result.truncated || result.has_more) throw new Error("SQL Server metadata exceeds the result limit");
  return result.rows;
}

export async function isSupportedSqlServerSecurityInstance(connectionId: string): Promise<boolean> {
  const [[edition, version] = []] = await catalog(connectionId, "SELECT CONVERT(int, SERVERPROPERTY(N'EngineEdition')), CONVERT(varchar(128), SERVERPROPERTY(N'ProductVersion'))");
  return [1, 2, 3, 4].includes(Number(edition)) && Number(text(version).split(".")[0]) >= 11;
}

export async function listSqlServerPrincipals(connectionId: string, kind: SqlServerSecurityKind): Promise<SqlServerPrincipal[]> {
  const rows = await catalog(
    connectionId,
    `SELECT p.principal_id, p.name, p.type, p.type_desc, p.is_disabled, p.is_fixed_role,
    CAST(CASE WHEN p.type = 'R' THEN CASE WHEN p.name = N'public' THEN 1 ELSE 0 END
      WHEN p.type <> 'S' OR p.principal_id <= 1 OR LEFT(p.name, 2) = N'##' OR p.name IN (ORIGINAL_LOGIN(), SUSER_SNAME()) THEN 1 ELSE 0 END AS bit),
    p.default_database_name, p.default_language_name, l.is_policy_checked, l.is_expiration_checked, SUSER_NAME(p.owning_principal_id),
    CASE WHEN p.type = 'S' THEN CONVERT(bit, LOGINPROPERTY(p.name, 'IsLocked')) END
    FROM sys.server_principals AS p LEFT JOIN sys.sql_logins AS l ON l.principal_id = p.principal_id
    WHERE p.type ${kind === "role" ? "=" : "<>"} 'R' ORDER BY p.name`,
  );
  return rows.map(([id, name, type, description, disabled, fixed, protectedPrincipal, database, language, checkPolicy, checkExpiration, owner, locked]) => ({
    id: Number(id),
    name: text(name),
    type: text(type),
    typeDescription: text(description),
    disabled: bit(disabled),
    fixed: bit(fixed),
    protected: bit(protectedPrincipal),
    defaultDatabase: text(database),
    defaultLanguage: text(language),
    checkPolicy: bit(checkPolicy),
    checkExpiration: bit(checkExpiration),
    owner: text(owner),
    locked: locked == null ? null : bit(locked),
  }));
}

export async function listSqlServerMemberships(connectionId: string, kind: SqlServerSecurityKind, principal: NonNullable<SqlServerSecuritySource["principal"]>): Promise<string[]> {
  const [member, target] = kind === "login" ? ["role", "member"] : ["member", "role"];
  const rows = await catalog(
    connectionId,
    `SELECT p.name FROM sys.server_role_members AS m
    JOIN sys.server_principals AS p ON p.principal_id = m.${member}_principal_id
    JOIN sys.server_principals AS s ON s.principal_id = m.${target}_principal_id
    WHERE s.principal_id = ${Number.isSafeInteger(principal.id) ? principal.id : -1} AND s.name = ${literal(principal.name)} ORDER BY p.name`,
  );
  return rows.map(([name]) => text(name));
}

export async function listSqlServerLoginOptions(connectionId: string) {
  const [databases, languages] = await Promise.all([catalog(connectionId, `SELECT name, HAS_DBACCESS(name), is_read_only, database_id FROM sys.databases WHERE state = 0 AND source_database_id IS NULL ORDER BY name`), catalog(connectionId, `SELECT name FROM sys.syslanguages ORDER BY name`)]);
  return {
    databases: databases.map(([name, accessible, readOnly, id]) => ({ name: text(name), accessible: bit(accessible), readOnly: bit(readOnly), temp: Number(id) === 2 })),
    languages: languages.map(([name]) => text(name)),
  };
}

export interface SqlServerDatabaseMapping {
  user: string;
  defaultSchema: string;
  editable: boolean;
  verified: boolean;
  roles: { name: string; member: boolean; editable: boolean }[];
}

export async function readSqlServerDatabaseMapping(connectionId: string, database: string, login: SqlServerSecuritySource["principal"]): Promise<SqlServerDatabaseMapping> {
  const principal = login ? `SELECT sid FROM master.sys.server_principals WHERE principal_id = ${Number.isSafeInteger(login.id) ? login.id : -1} AND name = ${literal(login.name)}` : "SELECT CAST(NULL AS varbinary(85)) AS sid";
  const rows = await catalog(
    connectionId,
    `WITH login_identity AS (${principal}), mapped AS (
      SELECT TOP (1) p.principal_id, p.name, p.default_schema_name
      FROM sys.database_principals AS p CROSS JOIN login_identity AS l
      WHERE (p.type IN ('S','U','G','E','X','C','K') AND p.principal_id > 4 AND p.sid = l.sid AND p.authentication_type <> 2)
         OR (p.principal_id = 1 AND l.sid = (SELECT d.owner_sid FROM master.sys.databases AS d WHERE d.name = DB_NAME()))
      ORDER BY p.principal_id
    )
    SELECT u.name, u.default_schema_name, u.principal_id, r.name,
      CAST(CASE WHEN m.member_principal_id IS NOT NULL THEN 1 ELSE 0 END AS bit),
      CAST(CASE WHEN EXISTS (SELECT 1 FROM login_identity) AND (
        HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'VIEW DEFINITION') = 1 OR
        HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'ALTER ANY USER') = 1
      ) THEN 1 ELSE 0 END AS bit)
    FROM (SELECT 1 AS seed) AS seed LEFT JOIN mapped AS u ON 1 = 1
    LEFT JOIN sys.database_principals AS r ON r.type = 'R'
    LEFT JOIN sys.database_role_members AS m ON m.role_principal_id = r.principal_id AND m.member_principal_id = u.principal_id
    ORDER BY r.name`,
    database,
  );
  const user = text(rows[0]?.[0]);
  return {
    user,
    defaultSchema: text(rows[0]?.[1]),
    editable: Number(rows[0]?.[2]) > 4,
    verified: !!user || bit(rows[0]?.[5]),
    roles: rows.flatMap(([, , , role, member]) => (text(role) ? [{ name: text(role), member: bit(member) || (!!user && role === "public"), editable: role !== "public" }] : [])),
  };
}

export async function listSqlServerExplicitPermissions(connectionId: string, principalId: number): Promise<SqlServerExplicitPermission[]> {
  if (!Number.isSafeInteger(principalId)) throw new Error("Invalid SQL Server principal ID");
  const rows = await catalog(
    connectionId,
    `SELECT pe.class, p.type, COALESCE(p.name, e.name), pe.permission_name, pe.state, g.name, pe.major_id
    FROM sys.server_permissions AS pe
    LEFT JOIN sys.server_principals AS p ON pe.class = 101 AND p.principal_id = pe.major_id
    LEFT JOIN sys.server_principals AS g ON g.principal_id = pe.grantor_principal_id
    LEFT JOIN sys.endpoints AS e ON pe.class = 105 AND e.endpoint_id = pe.major_id
    WHERE pe.grantee_principal_id = ${principalId} ORDER BY pe.class, pe.major_id, pe.permission_name, pe.grantor_principal_id`,
  );
  return rows.flatMap(([classId, type, name, permission, state, grantor, targetId]) => {
    const target = ({ 100: "server", 101: type === "R" ? "role" : "login", 105: "endpoint", 108: "availabilityGroup" } as const)[Number(classId) as 100 | 101 | 105 | 108];
    const action = permissionStates[text(state)];
    return target && action ? [{ target, targetName: text(name) || undefined, permission: text(permission), action, grantor: text(grantor), targetId: Number(targetId) }] : [];
  });
}

export async function listSqlServerSecurableOptions(connectionId: string, target: SqlServerPermissionTarget): Promise<{ permissions: string[]; targets: string[] }> {
  const names = {
    login: "SELECT name FROM sys.server_principals WHERE type <> 'R' ORDER BY name",
    role: "SELECT name FROM sys.server_principals WHERE type = 'R' ORDER BY name",
    endpoint: "SELECT name FROM sys.endpoints ORDER BY name",
    availabilityGroup: "SELECT name FROM sys.availability_groups ORDER BY name",
  };
  const [permissions, targets] = await Promise.all([
    catalog(connectionId, `SELECT permission_name FROM sys.fn_builtin_permissions(${literal(permissionClasses[target])}) WHERE permission_name <> N'CONNECT SQL' ORDER BY permission_name`),
    target === "server" ? [] : catalog(connectionId, names[target]),
  ]);
  return { permissions: permissions.map(([name]) => text(name)), targets: targets.map(([name]) => text(name)) };
}

export function sqlServerConnectPermissions(permissions: readonly SqlServerExplicitPermission[]): SqlServerExplicitPermission[] {
  return permissions.filter((entry) => entry.target === "server" && entry.permission === "CONNECT SQL");
}
