import type { DatabaseDependencyProvider, DependencyTreeNode } from "@/lib/database/databaseObjectDependencies";

export type SqlServerDependencyObjectType = "table" | "view" | "procedure" | "function" | "trigger";

const SUPPORTED_TYPES = new Set<SqlServerDependencyObjectType>(["table", "view", "procedure", "function", "trigger"]);

export function sqlServerDependencyObjectType(node: Pick<DependencyTreeNode, "type">): SqlServerDependencyObjectType | null {
  return SUPPORTED_TYPES.has(node.type as SqlServerDependencyObjectType) ? (node.type as SqlServerDependencyObjectType) : null;
}

function bracket(name: string): string {
  return `[${name.replaceAll("]", "]]")}]`;
}

function stringLiteral(value: string): string {
  return `N'${value.replaceAll("'", "''")}'`;
}

/**
 * Both directions over the dependency catalog. SQL Server 2008+ exposes
 * `sys.sql_expression_dependencies`; 2005 only has the deprecated
 * `sys.sql_dependencies`, so each branch is compiled only when it is taken.
 * SQL Server 2000 has neither catalog and reports the server's own error.
 */
export function sqlServerObjectDependenciesSql(options: { schema: string; objectName: string }): string {
  const target = `OBJECT_ID(${stringLiteral(`${bracket(options.schema)}.${bracket(options.objectName)}`)})`;
  const modern = `SELECT N'DEPENDS_ON' AS direction,
       COALESCE(d.referenced_schema_name, CASE WHEN d.referenced_class = 1 THEN OBJECT_SCHEMA_NAME(d.referenced_id) END) AS object_schema,
       d.referenced_entity_name AS object_name, d.referenced_class_desc AS object_class,
       d.is_caller_dependent AS caller_dependent, d.referenced_database_name AS object_database, d.referenced_server_name AS object_server
FROM sys.sql_expression_dependencies AS d
WHERE d.referencing_id = ${target} AND d.referencing_class = 1
UNION
SELECT N'REFERENCED_BY', CASE WHEN d.referencing_class = 1 THEN OBJECT_SCHEMA_NAME(d.referencing_id) END,
       CASE d.referencing_class WHEN 1 THEN OBJECT_NAME(d.referencing_id) WHEN 12 THEN dt.name WHEN 13 THEN st.name END,
       d.referencing_class_desc, d.is_caller_dependent, NULL, NULL
FROM sys.sql_expression_dependencies AS d
LEFT JOIN sys.triggers AS dt ON d.referencing_class = 12 AND dt.object_id = d.referencing_id
LEFT JOIN sys.server_triggers AS st ON d.referencing_class = 13 AND st.object_id = d.referencing_id
WHERE d.referenced_id = ${target} AND d.referenced_class = 1`;
  const legacy = `SELECT N'DEPENDS_ON' AS direction,
       CASE WHEN d.class IN (0, 1) THEN OBJECT_SCHEMA_NAME(d.referenced_major_id) WHEN d.class = 2 THEN SCHEMA_NAME(t.schema_id) WHEN d.class = 3 THEN SCHEMA_NAME(x.schema_id) END AS object_schema,
       CASE WHEN d.class IN (0, 1) THEN OBJECT_NAME(d.referenced_major_id) WHEN d.class = 2 THEN t.name WHEN d.class = 3 THEN x.name WHEN d.class = 4 THEN pf.name END AS object_name,
       CASE WHEN d.class IN (0, 1) THEN N'OBJECT_OR_COLUMN' WHEN d.class = 2 THEN N'TYPE' WHEN d.class = 3 THEN N'XML_SCHEMA_COLLECTION' WHEN d.class = 4 THEN N'PARTITION_FUNCTION' END AS object_class,
       CONVERT(bit, 0) AS caller_dependent, CONVERT(sysname, NULL) AS object_database, CONVERT(sysname, NULL) AS object_server
FROM sys.sql_dependencies AS d
LEFT JOIN sys.types AS t ON d.class = 2 AND t.user_type_id = d.referenced_major_id
LEFT JOIN sys.xml_schema_collections AS x ON d.class = 3 AND x.xml_collection_id = d.referenced_major_id
LEFT JOIN sys.partition_functions AS pf ON d.class = 4 AND pf.function_id = d.referenced_major_id
WHERE d.object_id = ${target}
UNION
SELECT N'REFERENCED_BY', OBJECT_SCHEMA_NAME(d.object_id), OBJECT_NAME(d.object_id),
       N'OBJECT_OR_COLUMN', CONVERT(bit, 0), NULL, NULL
FROM sys.sql_dependencies AS d
WHERE d.referenced_major_id = ${target} AND d.class IN (0, 1)`;
  const run = (sql: string) => `EXEC sys.sp_executesql ${stringLiteral(sql)}`;
  return `IF OBJECT_ID(N'sys.sql_expression_dependencies', N'V') IS NOT NULL\n  ${run(modern)};\nELSE\n  ${run(legacy)};`;
}

export const sqlServerDependencyProvider: DatabaseDependencyProvider = {
  databaseType: "sqlserver",
  supports(node: DependencyTreeNode): boolean {
    if (!sqlServerDependencyObjectType(node)) return false;
    // Trigger dependencies belong to the trigger itself; its parent is the table.
    if (node.type === "trigger" && !node.objectName && !node.label) return false;
    return !!(node.schema || node.parentSchema) && !!(node.objectName || node.label);
  },
  buildQuery(node: DependencyTreeNode): string | null {
    if (!sqlServerDependencyObjectType(node)) return null;
    const schema = node.schema || node.parentSchema;
    const objectName = node.objectName || node.label;
    if (!schema || !objectName) return null;
    return sqlServerObjectDependenciesSql({ schema, objectName });
  },
  targetLabel(node: DependencyTreeNode): { name: string } | null {
    const objectName = node.objectName || node.label;
    return objectName ? { name: objectName } : null;
  },
};
