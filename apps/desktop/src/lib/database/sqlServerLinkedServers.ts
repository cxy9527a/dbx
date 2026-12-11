import type { TreeNode } from "@/types/database";
import { formatError } from "@/lib/backend/errorUtils";

const SQLSERVER_LINKED_SCHEMA_PREFIX = "__dbx_sqlserver_linked__:";

export interface SqlServerLinkedSchemaRef {
  server: string;
  catalog: string;
  schema: string;
}

export function encodeSqlServerLinkedSchema(ref: SqlServerLinkedSchemaRef): string {
  return `${SQLSERVER_LINKED_SCHEMA_PREFIX}${[ref.server, ref.catalog, ref.schema].map(encodeURIComponent).join("|")}`;
}

export function parseSqlServerLinkedSchema(schema: string | undefined): SqlServerLinkedSchemaRef | null {
  if (!schema?.startsWith(SQLSERVER_LINKED_SCHEMA_PREFIX)) return null;
  const parts = schema.slice(SQLSERVER_LINKED_SCHEMA_PREFIX.length).split("|").map(decodeURIComponent);
  if (parts.length !== 3 || parts.some((part) => !part.trim())) return null;
  return { server: parts[0], catalog: parts[1], schema: parts[2] };
}

export function isSqlServerLinkedDirectory(node: TreeNode): boolean {
  if (node.type === "linked-server-root" || node.type === "linked-server" || node.type === "linked-server-catalog" || node.type === "linked-server-schema") return true;
  return (node.type === "group-tables" || node.type === "group-views") && !!node.schema?.startsWith(SQLSERVER_LINKED_SCHEMA_PREFIX);
}

export function hasLinkedDirectoryError(node: TreeNode | null | undefined): boolean {
  return !!node?.linkedDirectoryStatus && node.linkedDirectoryStatus.kind !== "empty";
}

export function sqlServerLinkedDirectoryFailure(error: unknown): NonNullable<TreeNode["linkedDirectoryStatus"]> {
  const reason = formatError(error);
  if (reason.includes("This driver does not support browsing linked servers.")) return { kind: "unsupported" };
  if (/permission (?:was )?denied|does not have permission|access (?:is |was )?denied|not authorized|no login.mapping exists|权限|權限/i.test(reason)) return { kind: "denied", reason };
  return { kind: "unavailable", reason };
}

export function isSqlServerLinkedNode(node: Pick<TreeNode, "linkedServer" | "linkedCatalog" | "linkedSchema" | "schema">): boolean {
  return !!node.linkedServer || !!node.linkedCatalog || !!node.linkedSchema || !!parseSqlServerLinkedSchema(node.schema);
}

export function sqlServerLinkedTableSchema(node: Pick<TreeNode, "linkedServer" | "linkedCatalog" | "linkedSchema">): string | undefined {
  if (!node.linkedServer || !node.linkedCatalog || !node.linkedSchema) return undefined;
  return encodeSqlServerLinkedSchema({
    server: node.linkedServer,
    catalog: node.linkedCatalog,
    schema: node.linkedSchema,
  });
}

export function quoteSqlServerIdentifier(name: string): string {
  return `[${name.replace(/\]/g, "]]")}]`;
}

export function sqlServerLinkedTableName(ref: SqlServerLinkedSchemaRef, tableName: string): string {
  return [ref.server, ref.catalog, ref.schema, tableName].map(quoteSqlServerIdentifier).join(".");
}
