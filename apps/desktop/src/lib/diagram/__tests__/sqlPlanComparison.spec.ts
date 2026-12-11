import { describe, expect, it } from "vitest";
import type { ExplainPlanNode } from "../explainPlan";
import { compareSqlPlanOperators, preferredSqlPlanStatement } from "../sqlPlanComparison";

function node(fields: Partial<ExplainPlanNode> = {}): ExplainPlanNode {
  return { id: "0", nodeType: "Scan", title: "Scan", children: [], details: [], ...fields };
}

const status = (left: Partial<ExplainPlanNode>, right: Partial<ExplainPlanNode>) => compareSqlPlanOperators([node(left)], [node(right)])[0].status;

describe("compareSqlPlanOperators", () => {
  it("aligns duplicate IDs by position and emits every one-sided descendant in preorder", () => {
    const subtree = node({ children: [node()] });
    const left = [node({ children: [node({ relation: "A" }), subtree] }), node()];
    const right = [node({ children: [node({ relation: "B" })] }), node({ children: [subtree] })];
    const differences = compareSqlPlanOperators(left, right);
    expect(differences.map(({ path, status }) => [path, status])).toEqual([
      ["1", "unchanged"],
      ["1.1", "changed"],
      ["1.2", "removed"],
      ["1.2.1", "removed"],
      ["2", "unchanged"],
      ["2.1", "added"],
      ["2.1.1", "added"],
    ]);
    expect(differences[1].before).toBe(left[0].children[0]);
    expect(differences[1].after).toBe(right[0].children[0]);
    expect(differences[2].after).toBeUndefined();
    expect(differences[5].before).toBeUndefined();
  });

  it("ignores ID and numeric formatting, including on runtime detail lines", () => {
    expect(status({ id: "31", cost: " 0.00500 ", rows: "10", width: "0", details: ["Actual Time: 1.0 ms"] }, { cost: "5e-3", rows: "1E+1", width: "-0.0", details: ["Actual Time: 1 ms"] })).toBe("unchanged");
    expect(compareSqlPlanOperators([], [])).toEqual([]);
  });

  it("reports operator, index, estimate, runtime metric and literal changes", () => {
    expect(status({}, { nodeType: "Sort" })).toBe("changed");
    expect(status({ index: "ix_a" }, { index: "ix_b" })).toBe("changed");
    for (const field of ["cost", "rows", "width"]) {
      expect(status({}, { [field]: "0" })).toBe("changed");
    }
    expect(status({ rows: "9007199254740992" }, { rows: "9007199254740993" })).toBe("changed");
    expect(status({}, { details: ["Actual Rows: 0"] })).toBe("changed");
    expect(status({ details: ["Actual Rows: 2"] }, { details: ["Actual Rows: 3"] })).toBe("changed");
    expect(status({ details: ["Expression: x='A'"] }, { details: ["Expression: x='a'"] })).toBe("changed");
  });

  it("walks very deep plans without recursive calls", () => {
    let root = node();
    for (let i = 1; i < 12000; i++) root = node({ children: [root] });
    const differences = compareSqlPlanOperators([root], []);
    expect(differences).toHaveLength(12000);
    expect(differences[11999].path.length).toBe(23999);
  });
});

const stmt = (text: string, queryHash = "") => ({ text, queryHash });

describe("preferredSqlPlanStatement", () => {
  const source = stmt("SELECT 'A'", "0xAB");
  it("prefers a unique case-insensitive hash over a text match", () => {
    expect(preferredSqlPlanStatement(source, [stmt(source.text), stmt("other", "0xab")])).toBe(1);
  });
  it("breaks hash ties only with unique trimmed text inside the tied group", () => {
    const tied = [stmt(source.text), stmt("SELECT 'a'", "0xab"), stmt(" " + source.text, "0xAB")];
    expect(preferredSqlPlanStatement(source, tied)).toBe(2);
    expect(preferredSqlPlanStatement(source, [...tied, source])).toBe(-1);
    expect(preferredSqlPlanStatement(source, [tied[0], tied[1], tied[1]])).toBe(-1);
  });
  it("requires unique nonempty exact text when no hash matches", () => {
    expect(preferredSqlPlanStatement(source, [stmt("SELECT 'a'"), stmt(source.text + "\n")])).toBe(1);
    expect(preferredSqlPlanStatement(source, [stmt("SELECT 'a'")])).toBe(-1);
    expect(preferredSqlPlanStatement(source, [stmt(source.text), stmt(source.text)])).toBe(-1);
    expect(preferredSqlPlanStatement(stmt(" "), [stmt("")])).toBe(-1);
    expect(preferredSqlPlanStatement(source, [])).toBe(-1);
  });
});
