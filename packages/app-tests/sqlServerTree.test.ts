import { test } from "vitest";
import assert from "node:assert/strict";
import { buildSqlServerDatabaseTreeNodes, withSqlServerDatabaseSecurity } from "../../apps/desktop/src/lib/database/sqlServerTree.ts";
import { sidebarTreeDisplayLabel } from "../../apps/desktop/src/lib/sidebar/sidebarTreeLabel.ts";
import { canTreeNodeShowExpander } from "../../apps/desktop/src/lib/sidebar/sidebarTreeItemLayout.ts";
import { isDirectNavigationTreeNode, treeNodeRowAction } from "../../apps/desktop/src/lib/sidebar/treeNodeClick.ts";
import { getTreeNodeIconInfo } from "../../apps/desktop/src/lib/sidebar/treeNodeIcon.ts";

for (const [schemas, expected] of [
  [["dbo", "zeta", "sales"], ["dbo", "sales", "zeta"]],
  [["dbo"], ["dbo"]],
  [["dbo", "cdc"], ["cdc", "dbo"]],
  [[], []],
]) {
  test(`SQL Server keeps the existing schema IDs and appends database security for [${schemas}]`, () => {
    const nodes = buildSqlServerDatabaseTreeNodes("conn", "app", schemas);
    assert.deepEqual(nodes.slice(0, -1).map(({ id, label, type }) => ({ id, label, type })), expected.map((label) => ({ id: `conn:app:${label}`, label, type: "schema" })));
    const security = nodes.at(-1)!;
    assert.equal(security.type, "sqlserver-database-security");
    assert.deepEqual(security.children?.map(({ type }) => type), ["sqlserver-database-users", "sqlserver-database-roles"]);
    const shortcuts = [security, ...security.children!];
    assert.deepEqual(shortcuts.map((node) => sidebarTreeDisplayLabel(node, (key) => `translated:${key}`)), ["security", "users", "roles"].map((key) => `translated:sqlServerDatabaseUsers.${key}`));
    for (const node of shortcuts) {
      assert.equal(node.connectionId, "conn");
      assert.equal(node.database, "app");
      assert.ok(getTreeNodeIconInfo(node));
      assert.equal(canTreeNodeShowExpander({ type: node.type }), node === security);
      assert.equal(isDirectNavigationTreeNode(node.type), node !== security);
      if (node !== security) assert.equal(treeNodeRowAction(node.type, false, "double"), "toggle");
    }
  });
}

test("SQL Server cache repair keeps one folder for the requested database without moving a pinned queries folder", () => {
  const [schema, security] = buildSqlServerDatabaseTreeNodes("conn", "app", ["sqlServerDatabaseUsers.security"]);
  const foreign = buildSqlServerDatabaseTreeNodes("other", "app", [])[0]!;
  const queries = { type: "saved-sql-root" as const, id: "queries", label: "tree.queries", pinned: true };
  security!.isExpanded = true;
  const repaired = withSqlServerDatabaseSecurity("conn", "app", [queries, schema!, foreign, security!, security!]);
  assert.deepEqual(repaired, [queries, schema, security]);
  assert.equal(repaired[2], security);
  assert.equal(withSqlServerDatabaseSecurity("conn", "app", repaired), repaired);
});

test("SQL Server shortcut IDs are disjoint from real names and other connection/database scopes", () => {
  const names = ["security", "users", "roles", "__sqlserver_security", "sqlServerDatabaseUsers.security", "security:roles", "sqlserver-database-security/a/app/users"];
  const ids = new Set<string>();
  for (const [connectionId, database] of [["a", "app"], ["b", "app"], ["a", "b/app"], ["a/b", "app"], ["a", "b%2Fapp"], ["a", "app:users"]]) {
    const nodes = buildSqlServerDatabaseTreeNodes(connectionId, database, names);
    const security = nodes.at(-1)!;
    for (const node of [security, ...security.children!]) {
      assert.ok(!ids.has(node.id));
      ids.add(node.id);
      assert.ok(!node.id.includes(":")); // Every legacy database/schema ID contains this delimiter.
    }
    assert.deepEqual(new Set(nodes.filter((node) => node.type === "schema").map((node) => node.id)), new Set(names.map((name) => `${connectionId}:${database}:${name}`)));
  }
});
