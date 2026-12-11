import { describe, expect, it } from "vitest";
import { sqlServerDependencyObjectType, sqlServerDependencyProvider, sqlServerObjectDependenciesSql } from "@/lib/database/sqlServerObjectDependencies";
import { databaseDependencyProviderFor } from "@/lib/database/databaseObjectDependencies";

const node = (overrides: Record<string, unknown>) => ({ type: "table", schema: "dbo", objectName: "Orders", label: "Orders", ...overrides }) as never;

describe("SQL Server object dependencies", () => {
  it("is registered for the SQL Server dialect only", () => {
    expect(databaseDependencyProviderFor("sqlserver")).toBe(sqlServerDependencyProvider);
    expect(databaseDependencyProviderFor("postgres")).toBeNull();
    expect(sqlServerDependencyObjectType({ type: "table" } as never)).toBe("table");
    expect(sqlServerDependencyObjectType({ type: "sequence" } as never)).toBeNull();
  });

  it("quotes the object once inside OBJECT_ID and never interpolates raw names", () => {
    const sql = sqlServerObjectDependenciesSql({ schema: "Sales]Arch", objectName: "Order'Lines" });
    // The inner batch is a quoted literal, so its quotes are doubled on the wire.
    const inner = sql.replaceAll("''", "'");
    expect(inner).toContain("OBJECT_ID(N'[Sales]]Arch].[Order''Lines]')");
    expect(inner).not.toContain("OBJECT_ID(N'[Sales]Arch]");
    expect(sql).toContain("OBJECT_ID(N''[Sales]]Arch].[Order''''Lines]'')");
  });

  it("keeps both directions and only compiles the branch the instance supports", () => {
    const sql = sqlServerObjectDependenciesSql({ schema: "dbo", objectName: "Orders" });
    expect(sql).toContain("IF OBJECT_ID(N'sys.sql_expression_dependencies', N'V') IS NOT NULL");
    expect(sql).toContain("EXEC sys.sp_executesql N'SELECT N''DEPENDS_ON''");
    expect(sql).toContain("d.referencing_id = OBJECT_ID");
    expect(sql).toContain("d.referenced_id = OBJECT_ID");
    expect(sql).toContain("sys.sql_dependencies");
    expect(sql).toContain("AND d.referenced_class = 1");
    expect(sql).toContain("d.referenced_database_name AS object_database");
    expect(sql).toContain("d.referenced_server_name AS object_server");
    expect(sql).toContain("d.class IN (0, 1)");
    expect(sql).not.toMatch(/d\.referencing_(?:schema|entity)_name/);
    expect(sql.slice(sql.indexOf("ELSE\n"))).not.toContain("d.referenced_class");
    expect(sql).toContain("ELSE");
    // The modern view is never referenced outside its guarded string literal.
    expect(sql.indexOf("FROM sys.sql_expression_dependencies AS d")).toBeGreaterThan(sql.indexOf("EXEC sys.sp_executesql"));
  });

  it("supports tables, views, procedures, functions and triggers with a schema", () => {
    for (const type of ["table", "view", "procedure", "function"]) {
      expect(sqlServerDependencyProvider.supports(node({ type }))).toBe(true);
    }
    expect(sqlServerDependencyProvider.supports(node({ type: "trigger", parentSchema: "dbo", parentName: "Orders" }))).toBe(true);
    expect(sqlServerDependencyProvider.supports(node({ type: "sequence" }))).toBe(false);
    expect(sqlServerDependencyProvider.supports(node({ schema: undefined, parentSchema: undefined }))).toBe(false);
    expect(sqlServerDependencyProvider.supports(node({ objectName: "", label: "" }))).toBe(false);
  });

  it("builds the query from the live node only", () => {
    const sql = sqlServerDependencyProvider.buildQuery(node({ schema: "hr", objectName: "Employees" })) ?? "";
    expect(sql.replaceAll("''", "'")).toContain("OBJECT_ID(N'[hr].[Employees]')");
    expect(sqlServerDependencyProvider.buildQuery(node({ type: "sequence" }))).toBeNull();
    expect(sqlServerDependencyProvider.buildQuery(node({ schema: undefined, parentSchema: undefined }))).toBeNull();
    expect(sqlServerDependencyProvider.targetLabel?.(node({}))).toEqual({ name: "Orders" });
  });
});
