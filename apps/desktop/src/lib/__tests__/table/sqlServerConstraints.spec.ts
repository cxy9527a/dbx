import { describe, expect, it } from "vitest";
import type { ConstraintInfo, QueryResult } from "@/types/database";
import { readSqlServerConstraintCatalog, sqlServerConstraintCatalogSql, stageSqlServerConstraint, type SqlServerConstraintForm } from "@/lib/table/sqlServerConstraints";

const info: ConstraintInfo = { name: "uq]'", constraint_type: "UNIQUE", definition: "", columns: ["a]", "b", "c"], ref_columns: [] };
const result = {
  rows: [
    ["db", "dbo", "t]", 8, "2026-01-01 00:00:00.000", "b,c", 9, "UQ", null, 2, 1, 1],
    ["db", "dbo", "t]", 8, "2026-01-01 00:00:00.000", "a]", 9, "UQ", null, 1, 1, 1],
  ],
} as QueryResult;

describe("SQL Server named constraint drafts", () => {
  it("reads exact key names in ordinal order and distinguishes the referenced constraint", () => {
    const { baseline, original } = readSqlServerConstraintCatalog(result, "db", "dbo", "t]", info);
    expect(baseline.columns).toEqual(["b,c", "a]"]);
    expect(original).toEqual({ objectId: 9, rebuildable: true, referenced: true, definition: { name: "uq]'", kind: "unique", columns: ["a]", "b,c"] } });
    expect(sqlServerConstraintCatalogSql("s]'", "t]", info.name)).toContain("QUOTENAME(N's]''')");
    expect(sqlServerConstraintCatalogSql("dbo", "t]", info.name)).toContain("o.name = N'uq]''' AND o.type IN ('C','UQ')");
  });

  it("rejects stale tables, stale columns, truncated reads and non-constraint rows", () => {
    for (const read of [
      () => readSqlServerConstraintCatalog(result, "other", "dbo", "t]", info),
      () => readSqlServerConstraintCatalog(result, "db", "dbo", "other", info),
      () => readSqlServerConstraintCatalog({ ...result, truncated: true }, "db", "dbo", "t]", info),
      () => readSqlServerConstraintCatalog(result, "db", "dbo", "t]", { ...info, columns: ["b", "c", "a]"] }),
      () => readSqlServerConstraintCatalog(result, "db", "dbo", "t]", { ...info, constraint_type: "INDEX" }),
    ])
      expect(read).toThrow();
  });

  it("retains staged edits when another form is canceled and removes a reverted change", () => {
    const { baseline, original } = readSqlServerConstraintCatalog(result, "db", "dbo", "t]", info);
    const form: SqlServerConstraintForm = { identity: "session", baseline, original, id: "existing", target: { kind: "unique", name: "new", columns: ["b,c", "a]"] } };
    const draft = stageSqlServerConstraint(undefined, form, form.target)!;
    const reopened = structuredClone(draft.changes[0]!.target!);
    reopened.name = "canceled";
    expect(draft.changes[0]!.target!.name).toBe("new");
    const second = { ...form, id: "added", original: null, target: { kind: "check" as const, name: "positive", expression: "[a]]] > 0" } };
    const both = stageSqlServerConstraint(draft, second, second.target)!;
    expect(stageSqlServerConstraint(both, form, original!.definition)?.changes.map((c) => c.id)).toEqual(["added"]);
    expect(stageSqlServerConstraint(draft, form, original!.definition)).toBeUndefined();
    expect(stageSqlServerConstraint(draft, form, null)?.changes[0]!.original).toEqual(original);
  });
});
