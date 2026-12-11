import { beforeEach, describe, expect, it, vi } from "vitest";
import { executeQuery } from "@/lib/backend/api";
import { databasePermissionNames, prepareDatabasePermission, readDatabasePermissions, readEffectiveDatabasePermissions, type DbPermissionSnapshot, type DbPermissionTarget } from "../sqlServerDatabasePermissions";
import type { QueryResult } from "@/types/database";

vi.mock("@/lib/backend/api", () => ({ executeQuery: vi.fn() }));
const query = vi.mocked(executeQuery);
const connection = "fixture-connection",
  database = "业务']库",
  user = "用]户'甲",
  grantor = "授]权'者";
const db: DbPermissionTarget = { scope: "database" };
const schema: DbPermissionTarget = { scope: "schema", schema: "营]销'组" };
const object: DbPermissionTarget = { ...schema, scope: "object", object: "订.单]" };
const column: DbPermissionTarget = { ...object, scope: "column", column: "额']度" };
const header = { database_name: database, database_id: 7, principal_name: user, principal_id: 12, principal_type: "S", principal_sid: "0x0102AB", fixed_role: 0 };
const emptyAcl = { class_id: null, major_id: null, minor_id: null, permission_name: null, permission_state: null, grantor_id: null, grantor_name: null, grantor_sid: null };
const caller = { caller_id: 42, caller_sid: "0x4210", can_inspect: 1 };
const snapshot: DbPermissionSnapshot = { database, databaseId: 7, principal: user, principalId: 12, sid: header.principal_sid, kind: "user", entries: [] };
type Row = Record<string, QueryResult["rows"][number][number]>;

function context(t: DbPermissionTarget = db) {
  return {
    ...header,
    schema_name: t.schema ?? null,
    schema_id: t.schema ? 5 : null,
    object_name: t.object ?? null,
    object_id: t.object ? 1001 : null,
    object_type: t.object ? "U" : null,
    object_created: t.object ? "2026-05-01 03:04:05.123" : null,
    column_name: t.column ?? null,
    column_id: t.column ? 6 : null,
  };
}
function acl(t: DbPermissionTarget, state = "G", permission = "SELECT") {
  return { class_id: t.object ? 1 : t.schema ? 3 : 0, major_id: t.object ? 1001 : t.schema ? 5 : 0, minor_id: t.column ? 6 : 0, permission_name: permission, permission_state: state, grantor_id: 27, grantor_name: grantor, grantor_sid: "0x2700" };
}
function result(records: Row[]): QueryResult {
  const columns = [...Object.keys(records[0]), "result_count"];
  return { columns, rows: records.map((r) => columns.map((k) => (k === "result_count" ? records.length : r[k]))), affected_rows: 0, execution_time_ms: 0 };
}
function reply(...records: Row[]) {
  query.mockResolvedValueOnce(result(records));
}
function read() {
  return readDatabasePermissions(connection, database, "user", user);
}
function asUserTarget(t: DbPermissionTarget = db, extras: Row = {}) {
  reply({ ...context(t), can_impersonate: 1, ...extras });
}
function innerBatch(sql: string) {
  const match = /EXEC sys\.sp_executesql N'((?:[^']|'')*)', N'@own bit'/.exec(sql);
  expect(match, "one bounded native batch").toBeTruthy();
  return match![1].replaceAll("''", "'");
}
function innerRead(sql: string) {
  const match = /\nEXEC\(N'((?:[^']|'')*)'\) AS USER = N'用\]户''甲';$/.exec(sql);
  expect(match, "one scoped execution as the selected user").toBeTruthy();
  return match![1].replaceAll("''", "'");
}
const lastSql = () => query.mock.calls[query.mock.calls.length - 1][2];
beforeEach(() => query.mockReset());

describe("visible explicit database permissions", () => {
  it("returns the selected principal and all four scopes, including column exceptions and hidden grantors", async () => {
    reply({ ...context(), ...acl(db, "G", "CREATE SYNONYM") }, { ...context(schema), ...acl(schema, "D") }, { ...context(object), ...acl(object, "W") }, { ...context(column), ...acl(column, "R"), grantor_name: null, grantor_sid: null });
    const s = await read();
    expect(s).toMatchObject({ database, databaseId: 7, principal: user, principalId: 12, kind: "user", sid: header.principal_sid, connectionId: connection, principalType: "S" });
    expect(s.entries.map(({ target, permission, state, grantor }) => [target, permission, state, grantor])).toEqual([
      [db, "CREATE SYNONYM", "G", grantor],
      [schema, "SELECT", "D", grantor],
      [object, "SELECT", "W", grantor],
      [column, "SELECT", "R", null],
    ]);
    expect(query).toHaveBeenCalledWith(connection, database, expect.any(String), undefined, undefined, { maxRows: 10000 });
    expect(lastSql()).toContain("p.name = N'用]户''甲'");
    expect(lastSql()).toContain("LEFT JOIN sys.database_permissions AS pe ON pe.grantee_principal_id = p.principal_id");
    expect(lastSql()).not.toMatch(/sys\.database_role_members|fn_my_permissions|\bUSE\b/i);
  });
  it("distinguishes a verified empty inventory from a missing role or a missing anchor", async () => {
    reply({ ...context(), ...emptyAcl });
    expect((await read()).entries).toEqual([]);
    reply({ ...context(), ...emptyAcl, principal_type: "R", principal_name: "业务角色" });
    expect(await readDatabasePermissions(connection, database, "role", "业务角色")).toMatchObject({ kind: "role", entries: [] });
    reply({ ...context(), ...emptyAcl, principal_name: null, principal_id: null, principal_sid: null, principal_type: null });
    await expect(read()).rejects.toThrow(/principal/i);
    query.mockResolvedValueOnce({ ...result([{ ...context(), ...emptyAcl }]), rows: [] });
    await expect(read()).rejects.toThrow(/metadata/i);
  });
  it.each([
    ["wrong database, same principal", { database_name: "另一库" }],
    ["wrong kind", { principal_type: "R" }],
    ["hidden principal SID", { principal_sid: null }],
    ["hidden schema name", { schema_name: null }],
    ["hidden object name", { object_name: null }],
    ["hidden column name", { column_name: null }],
    ["mismatched minor ID", { minor_id: 0 }],
    ["missing grantor ID", { grantor_id: null }],
    ["unknown state", { permission_state: "?" }],
    ["wrong object class", { class_id: 4 }],
    ["partial anchor", { class_id: null }],
  ] as const)("rejects %s", async (_label, change) => {
    reply({ ...context(column), ...acl(column), ...change });
    await expect(read()).rejects.toThrow();
  });
  it("checks every row and rejects a duplicate, a mixed-identity inventory and a partial page", async () => {
    const first = { ...context(column), ...acl(column) };
    for (const second of [first, { ...context(), ...emptyAcl }, { ...first, database_id: 8 }, { ...first, principal_sid: "0x22" }]) {
      reply(first, second);
      await expect(read()).rejects.toThrow();
    }
    const incomplete = result([first, { ...context(object), ...acl(object) }]);
    incomplete.rows.pop();
    query.mockResolvedValueOnce(incomplete);
    await expect(read()).rejects.toThrow(/metadata/i);
  });
  it("propagates denial and rejects truncated cells, malformed rows and untrusted column headers", async () => {
    const complete = result([{ ...context(), ...emptyAcl }]);
    for (const bad of [{ truncated: true }, { has_more: true }, { page_has_more: true }, { large_value_cells: [{ row_index: 0, column_index: 0, original_bytes: 300 }] }, { columns: [...complete.columns].reverse() }, { rows: [complete.rows[0].slice(0, -1)] }, { execution_error: true } as const]) {
      query.mockResolvedValueOnce({ ...complete, ...bad });
      await expect(read()).rejects.toThrow();
    }
    query.mockRejectedValueOnce(new Error("metadata permission denied"));
    await expect(read()).rejects.toThrow("metadata permission denied");
  });
});

describe("read-only preflight and approved T-SQL", () => {
  it.each([
    [db, "CONNECT", "grant", "GRANT CONNECT TO [用]]户'甲];"],
    [schema, "SELECT", "deny", "DENY SELECT ON SCHEMA::[营]]销'组] TO [用]]户'甲];"],
    [object, "UPDATE", "grantOption", "GRANT UPDATE ON OBJECT::[营]]销'组].[订.单]]] TO [用]]户'甲] WITH GRANT OPTION;"],
    [column, "REFERENCES", "grant", "GRANT REFERENCES ON OBJECT::[营]]销'组].[订.单]]] ([额']]度]) TO [用]]户'甲];"],
  ] as const)("previews the scoped native %s change", async (target, permission, action, ddl) => {
    reply({ ...context(target), ...emptyAcl, ...caller });
    const script = await prepareDatabasePermission(connection, snapshot, target, permission, action);
    const batch = innerBatch(script);
    expect(batch).toContain(ddl);
    expect(batch).toContain("observed.permission_state IS NULL");
    expect(batch).toContain("observed.result_count = 1");
    expect(batch).toContain("DB_NAME() AS database_name");
    expect(batch).toContain("DB_ID() AS database_id");
    expect(batch).toContain("CONVERT(varbinary(256), N'业务'']库')");
    expect(batch).toContain("observed.database_id = 7");
    expect(batch).toContain("observed.principal_id = 12");
    expect(batch).toContain("observed.principal_sid = N'0x0102AB'");
    expect(batch).toContain("observed.principal_type = N'S'");
    expect(batch).toContain("observed.fixed_role = 0");
    expect(batch).toContain("observed.can_inspect = 1");
    expect(batch.indexOf("RAISERROR")).toBeLessThan(batch.indexOf(ddl));
    expect(batch.indexOf("RETURN;")).toBeLessThan(batch.indexOf(ddl));
    expect(batch).toMatch(/SERIALIZABLE[\s\S]*BEGIN TRANSACTION[\s\S]*IF NOT EXISTS[\s\S]*RETURN;[\s\S]*COMMIT TRANSACTION/);
    expect(script).toContain("IF @own = 1 AND XACT_STATE() <> 0 ROLLBACK TRANSACTION");
    expect(script).not.toMatch(/\bTHROW\b|DECLARE @own bit\s*=|FROM\s*\(VALUES/i);
    expect(script).toContain("RAISERROR(N'SQL Server %d: %s', 16, 1, @error_number, @error_message)");
    expect(batch).not.toMatch(/\bUSE\b|\bCASCADE\b|^GO$/im);
    expect(query).toHaveBeenCalledTimes(1);
    expect(lastSql()).toMatch(/^SELECT /);
    expect(lastSql()).not.toMatch(/^(?:\s*GRANT|\s*DENY|\s*REVOKE|\s*EXEC)\b/im);
  });
  it("preserves the original grantor on a column REVOKE and binds its ID, SID, state, and target identity", async () => {
    const record = { ...context(column), ...acl(column, "W") };
    reply(record);
    const s = await read();
    reply({ ...record, ...caller });
    const sql = innerBatch(await prepareDatabasePermission(connection, s, column, "SELECT", "revoke"));
    expect(sql).toContain("REVOKE SELECT ON OBJECT::[营]]销'组].[订.单]]] ([额']]度]) FROM [用]]户'甲] AS [授]]权'者];");
    for (const check of [
      "pe.major_id = o.object_id",
      "pe.minor_id = c.column_id",
      "observed.schema_id = 5",
      "observed.object_id = 1001",
      "observed.column_id = 6",
      "observed.object_type = N'U'",
      "observed.object_created = N'2026-05-01 03:04:05.123'",
      "observed.grantor_id = 27",
      "observed.grantor_sid = N'0x2700'",
      "observed.permission_state = N'W'",
    ])
      expect(sql.indexOf(check)).toBeGreaterThan(-1);
    expect(sql).not.toContain("CASCADE");
    reply({ ...record, ...caller, caller_id: 27, caller_sid: "0x2700" });
    expect(innerBatch(await prepareDatabasePermission(connection, s, column, "SELECT", "revoke", grantor))).toContain("FROM [用]]户'甲];");
  });
  it("pins the direct object grant when creating an R exception on a previously unlisted column", async () => {
    const parent = { ...context(object), ...acl(object) };
    reply(parent);
    const s = await read();
    reply({ ...context(column), ...emptyAcl, ...caller });
    reply({ ...parent, ...caller });
    const sql = innerBatch(await prepareDatabasePermission(connection, s, column, "SELECT", "revoke"));
    expect(sql).toContain("observed.column_id = 6");
    expect(sql).toContain("observed.permission_state IS NULL");
    expect(sql).toContain("observed.minor_id = 0");
    expect(sql).toContain("observed.permission_state = N'G'");
    expect(sql).toContain("REVOKE SELECT ON OBJECT::[营]]销'组].[订.单]]] ([额']]度]) FROM [用]]户'甲] AS [授]]权'者];");
    reply({ ...context(column), ...emptyAcl, ...caller });
    reply({ ...parent, ...caller, permission_state: "D" });
    await expect(prepareDatabasePermission(connection, s, column, "SELECT", "revoke")).rejects.toThrow(/changed/i);
  });
  it("requires a choice for multiple grantors and guards the unselected grantor as well", async () => {
    const a = { ...context(), ...acl(db) },
      b = { ...a, grantor_id: 34, grantor_name: "乙", grantor_sid: "0x3400", permission_state: "W" };
    reply(a, b);
    const s = await read();
    for (const [chosen, error] of [
      [undefined, /multiple/i],
      ["替身", /substitute/i],
    ] as const) {
      reply({ ...a, ...caller }, { ...b, ...caller });
      await expect(prepareDatabasePermission(connection, s, db, "SELECT", "revoke", chosen)).rejects.toThrow(error);
    }
    reply({ ...a, ...caller }, { ...b, ...caller });
    const sql = innerBatch(await prepareDatabasePermission(connection, s, db, "SELECT", "revoke", "乙"));
    expect(sql).toContain("REVOKE SELECT FROM [用]]户'甲] AS [乙];");
    expect(sql).toContain("observed.result_count = 2");
    expect(sql).toContain("observed.grantor_id = 27");
    expect(sql).toContain("observed.grantor_id = 34");
    reply({ ...a, ...caller }, { ...a, ...caller });
    await expect(prepareDatabasePermission(connection, s, db, "SELECT", "revoke", grantor)).rejects.toThrow(/metadata/i);
  });
  it("fails closed on catalog changes between inventory and preview", async () => {
    const canonical = { ...context(column), ...acl(column) };
    reply(canonical);
    const s = await read();
    for (const change of [
      { database_id: 9 },
      { database_name: "Archive" },
      { principal_id: 13 },
      { principal_sid: "0x010A" },
      { principal_type: "U" },
      { schema_id: 15 },
      { object_id: 2001, major_id: 2001 },
      { column_id: 7, minor_id: 7 },
      { object_created: "2026-05-01 03:04:06.000" },
      { permission_state: "D" },
      { grantor_id: 28 },
      { grantor_sid: "0x2788" },
      { grantor_name: null, grantor_sid: null },
      { column_name: null },
      emptyAcl,
    ]) {
      reply({ ...canonical, ...caller, ...change });
      await expect(prepareDatabasePermission(connection, s, column, "SELECT", "revoke")).rejects.toThrow();
    }
    await expect(prepareDatabasePermission("other-connection", s, column, "SELECT", "revoke")).rejects.toThrow(/another connection/i);
  });
  it("rejects incomplete visibility, new or missing grants, no-op requests, and fixed roles", async () => {
    reply({ ...context(), ...emptyAcl, ...caller, can_inspect: 0 });
    await expect(prepareDatabasePermission(connection, snapshot, db, "SELECT", "grant")).rejects.toThrow(/visibility/i);
    expect(lastSql()).toContain("VIEW SECURITY DEFINITION");
    expect(lastSql()).toContain("VIEW DEFINITION");
    reply({ ...context(), ...acl(db), ...caller });
    await expect(prepareDatabasePermission(connection, snapshot, db, "SELECT", "grant")).rejects.toThrow(/changed/i);
    reply({ ...context(), ...emptyAcl, ...caller });
    await expect(prepareDatabasePermission(connection, snapshot, db, "SELECT", "revoke")).rejects.toThrow(/no matching explicit/i);
    reply({ ...context(), ...acl(db) });
    const s = await read();
    reply({ ...context(), ...acl(db), ...caller });
    await expect(prepareDatabasePermission(connection, s, db, "SELECT", "grant")).rejects.toThrow(/no matching explicit/i);
    reply({ ...context(), ...emptyAcl, ...caller, principal_type: "R", fixed_role: 1 });
    await expect(prepareDatabasePermission(connection, { ...snapshot, kind: "role" }, db, "SELECT", "grant")).rejects.toThrow(/fixed role/i);
    reply({ ...context(), ...emptyAcl, ...caller, principal_type: "R" });
    expect(innerBatch(await prepareDatabasePermission(connection, { ...snapshot, kind: "role" }, db, "SELECT", "grant"))).toContain("observed.principal_type = N'R'");
  });
  it("checks the catalog object type before previewing data or routine permissions", async () => {
    for (const [t, type, perm] of [
      [object, "U", "EXECUTE"],
      [object, "P", "SELECT"],
      [column, "P", "UPDATE"],
    ] as const) {
      reply({ ...context(t), ...emptyAcl, ...caller, object_type: type });
      await expect(prepareDatabasePermission(connection, snapshot, t, perm, "grant")).rejects.toThrow(/object type|routine/i);
    }
    reply({ ...context(object), ...emptyAcl, ...caller, object_type: "P" });
    expect(innerBatch(await prepareDatabasePermission(connection, snapshot, object, "EXECUTE", "grant"))).toContain("GRANT EXECUTE ON OBJECT::");
  });
  it("rejects invalid names, extra target parts, unsafe tokens and protected principals before querying", async () => {
    const allowed = databasePermissionNames("column");
    expect(allowed).toEqual(["SELECT", "UPDATE", "REFERENCES", "UNMASK"]);
    (allowed as string[]).push("DELETE");
    expect(databasePermissionNames("column")).not.toContain("DELETE");
    for (const [t, permission, action] of [
      [column, "DELETE", "grant"],
      [column, "SELECT; ALTER", "grant"],
      [column, "SELECT", "execute"],
      [{ ...db, column: "x" }, "SELECT", "deny"],
      [{ ...column, schema: undefined }, "SELECT", "deny"],
      [{ ...column, object: "x\0y" }, "SELECT", "grant"],
      [{ ...column, column: "x".repeat(129) }, "SELECT", "grant"],
      [{ scope: "constructor" }, "SELECT", "grant"],
    ] as const) {
      await expect(prepareDatabasePermission(connection, snapshot, t as DbPermissionTarget, permission, action as "grant")).rejects.toThrow();
    }
    for (const principal of ["dbo", "guest", "PUBLIC", "INFORMATION_SCHEMA", "sys", "##internal"]) await expect(prepareDatabasePermission(connection, { ...snapshot, principal }, db, "SELECT", "grant")).rejects.toThrow(/reserved/i);
    expect(query).not.toHaveBeenCalled();
  });
});

describe("effective database permissions under a scoped user token", () => {
  it.each([
    [db, "NULL, N'DATABASE'"],
    [schema, "N'[营]]销''组]', N'SCHEMA'"],
    [object, "N'[营]]销''组].[订.单]]]', N'OBJECT'"],
  ] as const)("reads inherited permissions for %s from the server with an empty explicit snapshot", async (t, args) => {
    asUserTarget(t);
    reply(...["UPDATE", "SELECT"].map((perm) => ({ ...context(t), permission_name: perm, reported: 1, target_known: 1 })));
    await expect(readEffectiveDatabasePermissions(connection, snapshot, t)).resolves.toEqual(["SELECT", "UPDATE"]);
    expect(query.mock.calls.every((args) => args[0] === connection && args[1] === database)).toBe(true);
    const sql = lastSql(),
      read = innerRead(sql);
    expect(sql.indexOf("RETURN;")).toBeLessThan(sql.indexOf("EXEC("));
    expect(read).toContain(`sys.fn_my_permissions(${args})`);
    expect(read).toContain("m.subentity_name IS NULL OR DATALENGTH(m.subentity_name) = 0");
    expect(read).toContain("AND p.principal_id = USER_ID()");
    expect(read).not.toContain("sys.database_permissions");
    expect(sql).not.toMatch(/EXEC(?:UTE)? AS USER|REVERT|AS LOGIN/i);
  });
  it("checks the raw selected column with HAS_PERMS_BY_NAME, including optional version-specific UNMASK", async () => {
    for (const withUnmask of [false, true]) {
      asUserTarget(column);
      const flags = [["SELECT", 1], ["UPDATE", 0], ["REFERENCES", 0], ...(withUnmask ? [["UNMASK", 1]] : [])];
      reply(...flags.map(([permission_name, allowed]) => ({ ...context(column), permission_name, allowed })));
      await expect(readEffectiveDatabasePermissions(connection, snapshot, column)).resolves.toEqual(withUnmask ? ["SELECT", "UNMASK"] : ["SELECT"]);
      const sql = innerRead(lastSql());
      expect(sql).toContain("HAS_PERMS_BY_NAME(N'[营]]销''组].[订.单]]]', N'OBJECT', f.permission_name, N'额'']度', N'COLUMN')");
      expect(sql).toContain("sys.fn_builtin_permissions(N'OBJECT') WHERE permission_name = N'UNMASK'");
    }
  });
  it("returns an empty result only for a complete and resolved target", async () => {
    asUserTarget();
    reply({ ...context(), permission_name: null, reported: null, target_known: 0 });
    await expect(readEffectiveDatabasePermissions(connection, snapshot, db)).resolves.toEqual([]);
    for (const extras of [{ target_known: null }, { reported: 1 }, { principal_id: 42 }, { database_id: 9 }, { principal_sid: "0x34" }]) {
      asUserTarget();
      reply({ ...context(), permission_name: null, reported: null, target_known: 0, ...extras });
      await expect(readEffectiveDatabasePermissions(connection, snapshot, db)).rejects.toThrow();
    }
  });
  it("checks every effective row for identity, completeness, duplicates, unknown values and column scope", async () => {
    const flags = ["SELECT", "UPDATE", "REFERENCES"].map((permission_name) => ({ ...context(column), permission_name, allowed: 0 }));
    for (const extra of [{ allowed: null }, { allowed: 2 }, { column_name: null }, { column_id: 8 }, { schema_id: 9 }, { principal_type: "U" }, { database_name: "另一库" }, { permission_name: "SELECT" }, { permission_name: "DELETE" }]) {
      asUserTarget(column);
      reply(...flags.slice(0, 2), { ...flags[2], ...extra });
      await expect(readEffectiveDatabasePermissions(connection, snapshot, column)).rejects.toThrow();
    }
    asUserTarget(column);
    reply(flags[0], flags[2]);
    await expect(readEffectiveDatabasePermissions(connection, snapshot, column)).rejects.toThrow();
  });
  it("rejects roles, groups, hidden targets and impersonation failures without falling back to the caller", async () => {
    await expect(readEffectiveDatabasePermissions(connection, { ...snapshot, kind: "role" }, db)).rejects.toThrow(/business user/i);
    expect(query).not.toHaveBeenCalled();
    const unavailable: Row[] = [{ can_impersonate: 0 }, { principal_type: "G" }, { principal_type: "X" }, { principal_type: "?" }, { object_name: null }];
    for (const extra of unavailable) {
      asUserTarget(object, extra);
      await expect(readEffectiveDatabasePermissions(connection, snapshot, object)).rejects.toThrow();
      expect(lastSql()).not.toContain("fn_my_permissions");
    }
    asUserTarget();
    query.mockRejectedValueOnce(new Error("Cannot execute as the database principal"));
    await expect(readEffectiveDatabasePermissions(connection, snapshot, db)).rejects.toThrow("Cannot execute as the database principal");
    expect(lastSql()).toContain("AS USER = N'用]户''甲'");
  });
});
