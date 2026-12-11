import { describe, expect, it } from "vitest";
import type { QueryResult } from "@/types/database";
import {
  buildAddSqlServerRoleMemberSql,
  buildCreateSqlServerUserSql,
  buildDropSqlServerRoleMemberSql,
  buildDropSqlServerUserSql,
  databasePrincipalChanged,
  guardDatabasePrincipalChange,
  readDatabaseUserContext,
  parseSqlServerAvailableLogins,
  parseSqlServerDatabaseRoles,
  parseSqlServerDatabaseUsers,
  parseSqlServerRoleMembers,
  rolesForSqlServerUser,
  sqlServerDatabaseRoleMembersSql,
  sqlServerDatabaseRolesSql,
  sqlServerDatabaseUsersSql,
} from "@/lib/database/sqlServerDatabaseUsers";

function result(columns: string[], rows: unknown[][]): QueryResult {
  return { columns, rows, affected_rows: 0, execution_time_ms: 0 };
}

const userColumns = ["name", "type_desc", "authentication", "default_schema", "create_date", "principal_id", "sid"];
const roleColumns = ["name", "is_fixed_role", "member_count", "principal_id", "sid"];
const databaseColumns = ["database_name", "database_id", "updateability", "version"];
const userRow = ["erp_app", "SQL_USER", "INSTANCE", "dbo", "2026-12-10 06:00:00.000", 12, "0x0A01"];
const roleRow = ["reporting", false, 0, 32, "0x01FF"];

describe("SQL Server database users", () => {
  it("builds the users, roles and membership reads", () => {
    expect(sqlServerDatabaseUsersSql()).toContain("dp.type IN ('S', 'U', 'G', 'E', 'X')");
    expect(sqlServerDatabaseUsersSql()).toContain("dp.principal_id > 4");
    expect(sqlServerDatabaseRolesSql()).toContain("r.type = 'R'");
    expect(sqlServerDatabaseRoleMembersSql()).toContain("sys.database_role_members");
  });

  it("parses users, roles and memberships", () => {
    expect(parseSqlServerDatabaseUsers(result(userColumns, [userRow]))).toEqual([{ name: "erp_app", typeDesc: "SQL_USER", authentication: "INSTANCE", defaultSchema: "dbo", createDate: "2026-12-10 06:00:00.000", id: 12, sid: "0x0a01" }]);
    expect(parseSqlServerDatabaseRoles(result(roleColumns, [["db_datareader", true, 3, 16390, "0x40"], roleRow]))).toEqual([
      { name: "db_datareader", isFixed: true, memberCount: 3, id: 16390, sid: "0x40" },
      { name: "reporting", isFixed: false, memberCount: 0, id: 32, sid: "0x01ff" },
    ]);
    expect(parseSqlServerRoleMembers(result(["role_name", "member_name"], [["db_datareader", "erp_app"]]))).toEqual([{ role: "db_datareader", member: "erp_app" }]);
    expect(parseSqlServerAvailableLogins(result(["name", "principal_id", "sid"], [["erp_login", 29, "0xAF"]]))).toEqual([{ name: "erp_login", id: 29, sid: "0xaf" }]);
  });

  it("binds a role change to the reviewed database, identities, and original membership", () => {
    const db = readDatabaseUserContext(result(databaseColumns, [["ERP'O", 7, "READ_WRITE", "16.0.1"]]), "ERP'O");
    const user = parseSqlServerDatabaseUsers(result(userColumns, [userRow]))[0]!;
    const role = parseSqlServerDatabaseRoles(result(roleColumns, [roleRow]))[0]!;
    const ddl = buildAddSqlServerRoleMemberSql(role.name, user.name)!;
    const sql = guardDatabasePrincipalChange(db, ddl, user, role, undefined, false);
    for (const check of ["DB_ID() <> 7", "N'ERP''O'", "principal_id = 12", "sid = 0x0a01", "principal_id = 32", "sid = 0x01ff", "EXISTS (SELECT 1 FROM sys.database_role_members", databasePrincipalChanged, "RETURN;"]) {
      expect(sql.slice(0, sql.indexOf(ddl))).toContain(check);
    }
    expect(sql.endsWith(ddl)).toBe(true);
    expect(() => guardDatabasePrincipalChange({ ...db, writable: false }, ddl, user, role)).toThrow();
    expect(() => guardDatabasePrincipalChange(db, ddl, { ...user, sid: null }, role)).toThrow();
    expect(() => readDatabaseUserContext(result(databaseColumns, [["Other", 7, "READ_WRITE", "16.0"]]), "ERP'O")).toThrow();
    expect(sqlServerDatabaseUsersSql(10)).not.toContain("authentication_type_desc");
    expect(buildAddSqlServerRoleMemberSql("team'1", "O'Brien", 10)).toContain("sys.sp_addrolemember @rolename = N'team''1', @membername = N'O''Brien'");
  });

  it.each([{ truncated: true }, { has_more: true }, { execution_error: true as const }, { columns: userColumns.slice(0, -1) }, { rows: [userRow.slice(0, -1)] }])("rejects incomplete principal results %j", (change) => {
    expect(() => parseSqlServerDatabaseUsers({ ...result(userColumns, [userRow]), ...change })).toThrow();
  });

  it("builds create/drop user statements with quoting and reserved-name guards", () => {
    expect(buildCreateSqlServerUserSql({ user: "erp_app", login: "erp_login" })).toBe("CREATE USER [erp_app] FOR LOGIN [erp_login];");
    expect(buildCreateSqlServerUserSql({ user: "erp]app" })).toBe("CREATE USER [erp]]app] WITHOUT LOGIN;");
    expect(buildCreateSqlServerUserSql({ user: "dbo", login: "x" })).toBeNull();
    expect(buildCreateSqlServerUserSql({ user: "  " })).toBeNull();
    expect(buildDropSqlServerUserSql("erp_app")).toBe("DROP USER [erp_app];");
    expect(buildDropSqlServerUserSql("guest")).toBeNull();
  });

  it("builds role membership changes and guards public", () => {
    expect(buildAddSqlServerRoleMemberSql("db_datareader", "erp_app")).toBe("ALTER ROLE [db_datareader] ADD MEMBER [erp_app];");
    expect(buildDropSqlServerRoleMemberSql("reporting", "erp_app")).toBe("ALTER ROLE [reporting] DROP MEMBER [erp_app];");
    expect(buildAddSqlServerRoleMemberSql("public", "erp_app")).toBeNull();
    expect(buildDropSqlServerRoleMemberSql("db_owner", "dbo")).toBeNull();
  });

  it("derives a user's roles from the membership read", () => {
    const members = [
      { role: "db_datareader", member: "erp_app" },
      { role: "reporting", member: "erp_app" },
      { role: "db_owner", member: "admin" },
    ];
    expect(rolesForSqlServerUser(members, "erp_app")).toEqual(["db_datareader", "reporting"]);
    expect(rolesForSqlServerUser(members, "missing")).toEqual([]);
  });
});
