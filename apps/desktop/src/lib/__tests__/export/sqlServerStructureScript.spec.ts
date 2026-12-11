import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SidebarStructureExportTarget } from "@/lib/sidebar/sidebarExportRuntime";
import { sqlServerStructureScript } from "@/lib/export/sqlServerStructureScript";
import { sqlServerObjectDependenciesSql } from "@/lib/database/sqlServerObjectDependencies";
import { quoteSqlServerIdentifier as quote } from "@/lib/database/sqlServerLinkedServers";

const api = vi.hoisted(() => ({ executeQuery: vi.fn(), getObjectSource: vi.fn(), getTableDdl: vi.fn() }));
vi.mock("@/lib/backend/api", () => api);

const metaCols = "db owner name kind visible column_count source_bytes ansi_nulls quoted_identifier parent_schema parent_name disabled fk_count missing_definition";
const fkCols = "fk_name ref_schema ref_table ordinal col ref_col on_delete on_update replication untrusted disabled";
const depCols = "direction object_schema object_name object_class caller_dependent object_database object_server";
const result = (columns: string, rows: unknown[][]) => ({ columns: columns.split(" "), rows });
const dep = (owner: string, name: string, db: string | null = null, server: string | null = null) => ["DEPENDS_ON", owner, name, "OBJECT_OR_COLUMN", false, db, server];
const fk = (name: string, schema: string, parent: string, ordinal = 1, col = "id", ref = "id") => [name, schema, parent, ordinal, col, ref, 0, 0, false, false, false];

function fixture(type: "table" | "procedure" | "view" | "function" | "trigger", name: string, schema = "dbo") {
  const identity = `${quote(schema)}.${quote(name)}`;
  const node: SidebarStructureExportTarget = { id: identity, type, connectionId: "conn", database: "db", schema, objectName: name, label: `display ${name}` };
  const source = type === "table" ? `CREATE TABLE ${identity} ([id] int PRIMARY KEY);` : `CREATE ${type} ${identity} AS SELECT 1 AS id;`;
  return { node, name, schema, identity, source, count: 1, refs: [] as unknown[][], fks: [] as unknown[][], parent: null as string | null, disabled: false };
}

function load(fixtures: ReturnType<typeof fixture>[]) {
  api.executeQuery.mockImplementation(async (conn, db, sql: string) => {
    expect(conn).toBe("conn");
    for (const f of fixtures.filter((item) => item.node.database === db)) {
      if (sql === sqlServerObjectDependenciesSql({ schema: f.schema, objectName: f.name })) return result(depCols, f.refs);
      if (!sql.includes(`OBJECT_ID(N'${f.identity.replaceAll("'", "''")}')`)) continue;
      if (sql.includes("AS fk_name")) return result(fkCols, f.fks);
      const kind = { table: "U", function: "FN", procedure: "P", view: "V", trigger: "TR" }[f.node.type as "table"];
      return result(metaCols, [[db, f.schema, f.name, kind, 1, f.count, f.source.length * 2, true, false, f.parent && f.schema, f.parent, f.disabled, new Set(f.fks.map((row) => row[0])).size, 0]]);
    }
    throw new Error(`Unexpected catalog request ${sql}`);
  });
  api.getObjectSource.mockImplementation(async (_conn, _db, schema, name, object_type) => ({ schema, name, object_type, source: fixtures.find((f) => f.name === name && f.schema === schema)?.source }));
  api.getTableDdl.mockImplementation(async (_conn, db, schema, name) => fixtures.find((f) => f.node.database === db && f.name === name && f.schema === schema)?.source);
  return () =>
    sqlServerStructureScript(
      fixtures.map((f) => f.node),
      () => {},
    );
}

beforeEach(() => vi.resetAllMocks());

describe("ordered SQL Server structure scripts", () => {
  it("orders FK and expression edges across schemas, with literal names and explicit external prerequisites", async () => {
    const view = fixture("view", " joined.]'", " x");
    const child = fixture("table", "t", "x");
    const parent = fixture("table", "t", " x");
    child.source = `CREATE TABLE ${child.identity} ([id] int, [x,]]'y] int DEFAULT (LEN('), FOREIGN KEY (')), CONSTRAINT [fk] FOREIGN KEY ([id]) REFERENCES ${parent.identity}([id]));\nCREATE INDEX ix ON ${child.identity} ([id]);`;
    child.count = 2;
    child.fks = [fk("fk", parent.schema, parent.name)];
    view.refs = [dep(child.schema, child.name), dep("x", "t", "remote", "linked"), ["DEPENDS_ON", " x", "t", "TYPE", false, null, null]];
    const script = await load([view, child, parent])();
    const names = [parent.source, `CREATE TABLE ${child.identity}`, `CREATE VIEW ${view.identity}`, `ALTER TABLE ${child.identity}`];
    const positions = names.map((label) => script.indexOf(label));
    expect(positions.every((position, i) => position >= 0 && (!i || position > positions[i - 1]!))).toBe(true);
    expect(script).toContain("-- Requires existing [linked].[remote].[x].[t]");
    expect(script).toContain("[x,]]'y] int DEFAULT (LEN('), FOREIGN KEY ('))");
    expect(script).toContain("CREATE INDEX ix ON [x].[t]");
    expect(script).toContain("\nGO\nCREATE VIEW [ x].[ joined.]]'] AS SELECT 1 AS id;\nGO\n");
  });

  it("defers mutual and self references once, preserving composite order, actions, replication, trust and disabled state", async () => {
    const a = fixture("table", "A"),
      b = fixture("table", "B");
    a.count = 2;
    a.source = "CREATE TABLE [dbo].[A] ([id] int, [odd,]]x] int, CONSTRAINT [A_B] FOREIGN KEY ([id]) REFERENCES [dbo].[B]([id]), CONSTRAINT [self,]]fk] FOREIGN KEY ([odd,]]x], [id]) REFERENCES [dbo].[A]([id], [odd,]]x]));";
    a.fks = [
      fk("A_B", "dbo", "B"),
      ...[
        [1, "odd,]x", "id"],
        [2, "id", "odd,]x"],
      ].map(([i, col, ref]) => ["self,]fk", "dbo", "A", i, col, ref, 1, 2, true, true, true]),
    ];
    b.source = "CREATE TABLE [dbo].[B] ([id] int, CONSTRAINT [B_A] FOREIGN KEY ([id]) REFERENCES [dbo].[A]([id]));";
    b.fks = [fk("B_A", "dbo", "A")];
    const script = await load([a, b])();
    expect(script.slice(0, script.indexOf("ALTER TABLE"))).not.toContain("FOREIGN KEY");
    expect(script.match(/ADD CONSTRAINT/g)).toHaveLength(3);
    expect(script).toContain("WITH NOCHECK ADD CONSTRAINT [self,]]fk] FOREIGN KEY ([odd,]]x], [id]) REFERENCES [dbo].[A] ([id], [odd,]]x]) ON DELETE CASCADE ON UPDATE SET NULL NOT FOR REPLICATION;");
    expect(script).toContain("ALTER TABLE [dbo].[A] NOCHECK CONSTRAINT [self,]]fk];");
  });

  it("uses catalog trigger ownership and module settings and normalizes only the declaration", async () => {
    const trigger = fixture("trigger", "tr ig");
    const parent = fixture("table", "owner.table");
    trigger.source = "/* heading */ ALTER TRIGGER [old] ON [original] AFTER INSERT AS BEGIN SELECT N'ALTER TRIGGER [old]'; END -- keep";
    trigger.parent = parent.name;
    trigger.disabled = true;
    const script = await load([trigger, parent])();
    expect(script.indexOf(parent.source)).toBeLessThan(script.indexOf("CREATE TRIGGER"));
    expect(script).toContain("SET QUOTED_IDENTIFIER OFF;\nGO\n/* heading */ CREATE TRIGGER [dbo].[tr ig] ON [dbo].[owner.table] AFTER INSERT AS BEGIN SELECT N'ALTER TRIGGER [old]'; END -- keep\nGO\nDISABLE TRIGGER [dbo].[tr ig] ON [dbo].[owner.table];");
  });

  it("rejects expression cycles and caller-dependent names", async () => {
    const a = fixture("function", "A"),
      b = fixture("view", "B");
    a.refs = [dep("dbo", "B")];
    b.refs = [dep("dbo", "A")];
    const run = load([a, b]);
    await expect(run()).rejects.toThrow(/cycle.*\[dbo\]/);
    b.refs = [["DEPENDS_ON", null, "other", "OBJECT_OR_COLUMN", true, null, null]];
    await expect(run()).rejects.toThrow(/resolve dependency/);
  });

  it("switches database batches for same-name objects and orders explicit cross-database dependencies", async () => {
    const proc = fixture("procedure", "read"),
      local = fixture("table", "T"),
      other = fixture("table", "T");
    other.node.database = "other].db";
    other.source = "CREATE TABLE [dbo].[T] ([foreign id] int);";
    proc.refs = [dep("dbo", "T", other.node.database)];
    const script = await load([proc, local, other])();
    expect(script).toContain(`USE [db];\nGO\n${local.source}\nGO\nUSE [other]].db];\nGO\n${other.source}\nGO\nUSE [db];\nGO`);
    expect(script.indexOf(other.source)).toBeLessThan(script.indexOf("CREATE PROCEDURE"));
  });

  it.each(["connectionId", "catalog"] as const)("rejects different %s values before looking up same-name objects", async (field) => {
    const a = fixture("table", "T"),
      b = fixture("table", "T");
    b.node[field] = "other";
    await expect(load([a, b])()).rejects.toThrow(/one SQL Server connection and catalog/);
    expect(api.executeQuery).not.toHaveBeenCalled();
  });

  it.each([{ has_more: true }, { page_has_more: true }, { truncated: true }, { large_value_cells: [{}] }, { execution_error: true }, { columns: [] }])("rejects incomplete catalog results %j", async (change) => {
    const run = load([fixture("table", "T")]);
    api.executeQuery.mockResolvedValueOnce({ ...result(metaCols, []), ...change });
    await expect(run()).rejects.toThrow();
  });

  it("rejects unreadable or partial module and table sources", async () => {
    const routine = fixture("procedure", "p");
    const run = load([routine]);
    api.getObjectSource.mockResolvedValueOnce({ name: "p", schema: "dbo", object_type: "PROCEDURE", source: "" }).mockResolvedValueOnce({ name: "p", schema: "dbo", object_type: "PROCEDURE", source: "CREATE PROCEDURE dbo.p" });
    await expect(run()).rejects.toThrow(/incomplete/);
    await expect(run()).rejects.toThrow(/incomplete/);
    const table = fixture("table", "t");
    const exportTable = load([table]);
    table.fks = [fk("missing", "dbo", "other")];
    await expect(exportTable()).rejects.toThrow(/foreign key definitions are incomplete/);
    table.fks = [];
    table.source += "\n-- Omitted unsupported SQL Server index type XML.";
    await expect(exportTable()).rejects.toThrow(/unsupported/);
  });
});
