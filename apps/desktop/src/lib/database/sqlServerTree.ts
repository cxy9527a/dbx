import type { TreeNode } from "@/types/database";
import { sortSidebarNames } from "@/lib/database/databaseTree";

export const SQLSERVER_DEFAULT_SCHEMA = "dbo";

export function withSqlServerDatabaseSecurity(connectionId: string, database: string, children: TreeNode[]): TreeNode[] {
  // Schema IDs contain raw colon-separated names. Keep shortcuts in a disjoint namespace.
  const id = `sqlserver-database-security/${encodeURIComponent(connectionId)}/${encodeURIComponent(database)}`;
  const folders = children.filter((child) => child.type === "sqlserver-database-security");
  const existing = folders.find((child) => child.id === id && child.connectionId === connectionId && child.database === database);
  if (folders.length === 1 && existing) return children;
  const folder: TreeNode = existing ?? {
    id,
    type: "sqlserver-database-security",
    label: "sqlServerDatabaseUsers.security",
    connectionId,
    database,
    isExpanded: false,
    children: [
      { id: `${id}/users`, type: "sqlserver-database-users", label: "sqlServerDatabaseUsers.users", connectionId, database, isExpanded: false },
      { id: `${id}/roles`, type: "sqlserver-database-roles", label: "sqlServerDatabaseUsers.roles", connectionId, database, isExpanded: false },
    ],
  };
  const result = children.filter((child) => child.type !== "sqlserver-database-security");
  const last = result[result.length - 1];
  if (last?.type === "saved-sql-root" && !last.pinned) result.splice(-1, 0, folder);
  else result.push(folder);
  return result;
}

export function buildSqlServerDatabaseTreeNodes(connectionId: string, database: string, schemas: string[]): TreeNode[] {
  const databaseNodeId = `${connectionId}:${database}`;
  const children = sortSidebarNames(schemas).map((schema) => ({
    id: `${databaseNodeId}:${schema}`,
    label: schema,
    type: "schema" as const,
    connectionId,
    database,
    schema,
    isExpanded: false,
    children: [],
  }));
  return withSqlServerDatabaseSecurity(connectionId, database, children);
}
