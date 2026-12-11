import * as api from "@/lib/backend/api";
import { sqlServerDependencyObjectType, sqlServerObjectDependenciesSql, type SqlServerDependencyObjectType } from "@/lib/database/sqlServerObjectDependencies";
import { isSqlServerLinkedNode, quoteSqlServerIdentifier as quote } from "@/lib/database/sqlServerLinkedServers";
import type { SidebarStructureExportTarget } from "@/lib/sidebar/sidebarExportRuntime";
import { tokenizeSqlSemantic, tokenIsIdentifier, unquoteSqlSemanticIdentifier } from "@/lib/sql/semantic/tokens";
import { joinSqlStatementsForScript } from "@/lib/sql/sqlBatchScript";
import type { QueryResult } from "@/types/database";

const qualified = (schema: string, name: string) => `${quote(schema)}.${quote(name)}`;
const literal = (value: string) => `N'${value.replaceAll("'", "''")}'`;
const key = (database: string, schema: string, name: string) => JSON.stringify([database, schema, name]);
const moduleKinds = { view: "VIEW", procedure: "PROCEDURE", function: "FUNCTION", trigger: "TRIGGER" } as const;
const catalogTypes: Record<SqlServerDependencyObjectType, readonly string[]> = { table: ["U"], view: ["V"], procedure: ["P"], function: ["FN", "IF", "TF"], trigger: ["TR"] };

function metadataSql(identity: string) {
  return `SELECT DB_NAME() AS db, OBJECT_SCHEMA_NAME(o.object_id) AS owner, o.name AS name, RTRIM(o.type) AS kind,
    HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'VIEW DEFINITION') AS visible,
    (SELECT COUNT(*) FROM sys.columns AS c WHERE c.object_id = o.object_id) AS column_count,
    DATALENGTH(m.definition) AS source_bytes, m.uses_ansi_nulls AS ansi_nulls, m.uses_quoted_identifier AS quoted_identifier,
    OBJECT_SCHEMA_NAME(tr.parent_id) AS parent_schema, OBJECT_NAME(tr.parent_id) AS parent_name, tr.is_disabled AS disabled,
    (SELECT COUNT(*) FROM sys.foreign_keys AS fk WHERE fk.parent_object_id = o.object_id) AS fk_count,
    CASE WHEN EXISTS (SELECT 1 FROM sys.computed_columns AS c WHERE c.object_id = o.object_id AND c.definition IS NULL)
           OR EXISTS (SELECT 1 FROM sys.columns AS c WHERE c.object_id = o.object_id AND c.default_object_id <> 0 AND OBJECT_DEFINITION(c.default_object_id) IS NULL)
         THEN 1 ELSE 0 END AS missing_definition
FROM sys.objects AS o LEFT JOIN sys.sql_modules AS m ON m.object_id = o.object_id
LEFT JOIN sys.triggers AS tr ON tr.object_id = o.object_id AND tr.parent_class = 1
WHERE o.object_id = OBJECT_ID(${literal(identity)})`;
}

function foreignKeysSql(identity: string) {
  return `SELECT fk.name AS fk_name, OBJECT_SCHEMA_NAME(fk.referenced_object_id) AS ref_schema, OBJECT_NAME(fk.referenced_object_id) AS ref_table,
    fc.constraint_column_id AS ordinal, COL_NAME(fc.parent_object_id, fc.parent_column_id) AS col, COL_NAME(fc.referenced_object_id, fc.referenced_column_id) AS ref_col,
    fk.delete_referential_action AS on_delete, fk.update_referential_action AS on_update,
    fk.is_not_for_replication AS [replication], fk.is_not_trusted AS untrusted, fk.is_disabled AS disabled
FROM sys.foreign_keys AS fk LEFT JOIN sys.foreign_key_columns AS fc ON fc.constraint_object_id = fk.object_id
WHERE fk.parent_object_id = OBJECT_ID(${literal(identity)}) ORDER BY fk.object_id, fc.constraint_column_id`;
}

function rows(result: QueryResult, columns: string) {
  if (result.execution_error || result.error) throw new Error(result.error?.detail || String(result.rows[0]?.[0] ?? "SQL Server catalog read failed"));
  if (result.truncated || result.has_more || result.page_has_more || result.large_value_cells?.length || result.columns.map((name) => name.toLowerCase()).join(" ") !== columns || result.rows.some((row) => row.length !== result.columns.length)) {
    throw new Error("Incomplete SQL Server catalog result");
  }
  return result.rows;
}

function text(value: unknown): string {
  if (typeof value !== "string" || !value.length) throw new Error("Missing SQL Server catalog identifier or definition");
  return value;
}

function bit(value: unknown): boolean {
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;
  throw new Error("Missing SQL Server catalog flag");
}

function action(kind: string, code: unknown): string {
  const actions = ["", "CASCADE", "SET NULL", "SET DEFAULT"];
  if (typeof code !== "number" || !Number.isInteger(code) || actions[code] === undefined) throw new Error("Incomplete foreign key action");
  return code ? ` ON ${kind} ${actions[code]}` : "";
}

function readForeignKeys(result: QueryResult, database: string, identity: string) {
  const keys = new Map<string, { parent: string; parentLabel: string; columns: string[]; refColumns: string[]; suffix: string; trusted: boolean; disabled: boolean }>();
  for (const [name, schema, table, ordinal, column, refColumn, onDelete, onUpdate, replication, untrusted, disabled] of rows(result, "fk_name ref_schema ref_table ordinal col ref_col on_delete on_update replication untrusted disabled")) {
    const fkName = text(name);
    const parentSchema = text(schema);
    const parentTable = text(table);
    const parent = key(database, parentSchema, parentTable);
    const fk = keys.get(fkName) ?? { parent, parentLabel: qualified(parentSchema, parentTable), columns: [], refColumns: [], suffix: action("DELETE", onDelete) + action("UPDATE", onUpdate) + (bit(replication) ? " NOT FOR REPLICATION" : ""), trusted: !bit(untrusted), disabled: bit(disabled) };
    if (ordinal !== fk.columns.length + 1 || parent !== fk.parent) throw new Error(`Incomplete foreign key ${quote(fkName)}`);
    fk.columns.push(quote(text(column)));
    fk.refColumns.push(quote(text(refColumn)));
    keys.set(fkName, fk);
  }
  return Array.from(keys, ([name, fk]) => ({
    name,
    parent: fk.parent,
    parentLabel: fk.parentLabel,
    sql:
      `ALTER TABLE ${identity} WITH ${fk.trusted ? "CHECK" : "NOCHECK"} ADD CONSTRAINT ${quote(name)} FOREIGN KEY (${fk.columns.join(", ")}) REFERENCES ${fk.parentLabel} (${fk.refColumns.join(", ")})${fk.suffix};` + (fk.disabled ? `\nALTER TABLE ${identity} NOCHECK CONSTRAINT ${quote(name)};` : ""),
  }));
}

/** Remove only named, top-level FK clauses from the table renderer. Keep column expressions, keys, indexes and comments verbatim. */
function tableBatch(ddl: string, identity: string, columnCount: unknown, foreignKeys: ReturnType<typeof readForeignKeys>) {
  const all = tokenizeSqlSemantic(ddl, "sqlserver", { fullwidthParenthesesAsDelimiters: false });
  if (all.some((t) => t.closed === false || (t.kind === "comment" && (/^-- (?:Omitted unsupported SQL Server|CHECK and index metadata may be incomplete)/.test(t.text) || (t.text.startsWith("/*") && (!t.text.endsWith("*/") || t.text.includes("/*", 2)))))))
    throw new Error("Incomplete or unsupported SQL Server table definition");
  const tokens = all.filter((t) => t.kind !== "comment");
  const [create, table, schema, dot, name, open] = tokens;
  if (create?.normalized !== "create" || table?.normalized !== "table" || !tokenIsIdentifier(schema) || dot?.text !== "." || !tokenIsIdentifier(name) || open?.text !== "(" || qualified(unquoteSqlSemanticIdentifier(schema), unquoteSqlSemanticIdentifier(name)) !== identity)
    throw new Error("Table definition does not match the selected identity");
  const remaining = new Set(foreignKeys.map((fk) => fk.name));
  const items: string[] = [];
  let start = 6;
  let from = open.span.end;
  let columns = 0;
  for (let i = start; i < tokens.length; i++) {
    const end = tokens[i]!;
    const close = end.text === ")" && end.depth === 0;
    if (!close && !(end.text === "," && end.depth === 1)) continue;
    const first = tokens[start];
    if (start === i || !tokenIsIdentifier(first)) break;
    const constraint = tokens[start + 1];
    const foreignKey = first.normalized === "constraint" && tokens[start + 2]?.normalized === "foreign" && tokens[start + 3]?.normalized === "key";
    if (foreignKey) {
      if (!tokenIsIdentifier(constraint) || !remaining.delete(unquoteSqlSemanticIdentifier(constraint))) throw new Error("Foreign key definition and catalog disagree");
    } else {
      if (tokens.slice(start, i).some((t) => t.kind === "word" && t.normalized === "references" && t.depth === 1)) throw new Error("Cannot safely defer an inline foreign key");
      if (first.kind === "quoted_identifier" || !["constraint", "primary", "unique", "check", "period"].includes(first.normalized)) columns++;
      items.push(ddl.slice(from, end.span.start));
    }
    if (close) {
      if (!columns || columnCount !== columns || remaining.size) break;
      const closingGap = foreignKey ? ddl.slice(tokens[i - 1]!.span.end, end.span.start) : "";
      return ddl.slice(0, open.span.end) + items.join(",") + closingGap + ddl.slice(end.span.start);
    }
    start = i + 1;
    from = end.span.end;
  }
  throw new Error("Table columns or foreign key definitions are incomplete");
}

function moduleBatch(source: string, kind: keyof typeof moduleKinds, identity: string, parent?: string): string {
  const all = tokenizeSqlSemantic(source, "sqlserver");
  if (all.some((t) => t.kind === "comment" && t.text.startsWith("/*") && t.text.includes("/*", 2))) throw new Error("Cannot verify a module declaration with nested block comments");
  const tokens = all.filter((t) => t.kind !== "comment");
  const first = tokens[0];
  const typeIndex = first?.normalized === "create" && tokens[1]?.normalized === "or" && tokens[2]?.normalized === "alter" ? 3 : 1;
  const type = tokens[typeIndex];
  if (!first || !["create", "alter"].includes(first.normalized) || !(type?.normalized === kind || (kind === "procedure" && type?.normalized === "proc"))) throw new Error("Missing SQL Server module declaration");
  function nameEnd(start: number) {
    let end = start;
    if (tokens[start + 1]?.text === ".") end += 2;
    if (!tokenIsIdentifier(tokens[start]) || !tokenIsIdentifier(tokens[end]) || tokens[end + 1]?.text === ".") throw new Error("Unsupported SQL Server module declaration");
    return end;
  }
  const name = nameEnd(typeIndex + 1);
  let rest = source.slice(tokens[name]!.span.end);
  if (parent) {
    const on = tokens[name + 1];
    if (on?.normalized !== "on") throw new Error("Missing SQL Server trigger parent");
    const end = nameEnd(name + 2);
    rest = ` ON ${parent}` + source.slice(tokens[end]!.span.end);
  }
  if (!rest.trim()) throw new Error("Missing SQL Server module body");
  return source.slice(0, first.span.start) + `CREATE ${moduleKinds[kind]} ${identity}` + rest;
}

interface ScriptObject {
  database: string;
  identity: string;
  kind: SqlServerDependencyObjectType;
  schema: string;
  name: string;
  batches: string[];
  dependencies: Set<ScriptObject>;
  foreignKeys: ReturnType<typeof readForeignKeys>;
}

function reaches(from: ScriptObject, target: ScriptObject) {
  const pending = [from];
  const visited = new Set<ScriptObject>();
  while (pending.length) {
    const next = pending.pop()!;
    if (next === target) return true;
    if (visited.has(next)) continue;
    visited.add(next);
    for (const dependency of next.dependencies) pending.push(dependency);
  }
  return false;
}

/** A single-database export is portable. Multi-database selections switch database only at batch boundaries. */
export async function sqlServerStructureScript(targets: readonly SidebarStructureExportTarget[], checkCurrent: () => void): Promise<string> {
  const { connectionId, catalog } = targets[0]!;
  const multipleDatabases = new Set(targets.map((node) => node.database)).size > 1;
  const objects = new Map<string, ScriptObject>();
  for (const node of targets) {
    if (node.connectionId !== connectionId || node.catalog !== catalog) throw new Error("Select objects from one SQL Server connection and catalog per structure script");
    const kind = sqlServerDependencyObjectType(node);
    const schema = node.schema || node.parentSchema;
    const name = node.objectName ?? (node.type === "trigger" && node.meta && "name" in node.meta ? node.meta.name : node.label);
    if (!kind || !schema || !name || isSqlServerLinkedNode(node)) throw new Error(`Cannot verify the SQL Server identity of ${node.label}`);
    const id = key(node.database, schema, name);
    if (objects.get(id)?.kind === kind) continue; // A trigger can appear under both the schema and its table.
    if (objects.has(id)) throw new Error(`Conflicting object kinds for ${qualified(schema, name)}`);
    objects.set(id, { database: node.database, identity: qualified(schema, name), kind, schema, name, batches: [], dependencies: new Set(), foreignKeys: [] });
  }
  const prerequisites = new Set<string>();
  const query = async (database: string, sql: string) => {
    checkCurrent();
    const result = await api.executeQuery(connectionId, database, sql, undefined, undefined, { catalog });
    checkCurrent();
    return result;
  };
  for (const object of objects.values()) {
    const { database, schema, name, identity, kind } = object;
    try {
      const meta = rows(await query(database, metadataSql(identity)), "db owner name kind visible column_count source_bytes ansi_nulls quoted_identifier parent_schema parent_name disabled fk_count missing_definition");
      const row = meta[0];
      if (meta.length !== 1 || !row || row[0] !== database || row[1] !== schema || row[2] !== name || !catalogTypes[kind].includes(String(row[3]))) throw new Error("Selected object is missing or its identity changed");
      if (!bit(row[4])) throw new Error("Database VIEW DEFINITION permission is required to verify dependencies");
      if (kind === "table") {
        if (bit(row[13])) throw new Error("A computed column or default definition is unavailable");
        object.foreignKeys = readForeignKeys(await query(database, foreignKeysSql(identity)), database, identity);
        if (row[12] !== object.foreignKeys.length) throw new Error("Incomplete SQL Server foreign key catalog");
        const ddl = await api.getTableDdl(connectionId, database, schema, name, undefined, catalog, true);
        checkCurrent();
        object.batches.push(tableBatch(ddl, identity, row[5], object.foreignKeys));
      } else {
        const source = await api.getObjectSource(connectionId, database, schema, name, moduleKinds[kind], undefined, undefined, catalog ? { catalog } : undefined);
        checkCurrent();
        if (source.schema !== schema || source.name !== name || source.object_type !== moduleKinds[kind] || !source.source || Number(row[6]) !== source.source.length * 2) throw new Error("Module definition is missing, encrypted or incomplete");
        let parent: string | undefined;
        if (kind === "trigger") {
          parent = qualified(text(row[9]), text(row[10]));
          const selected = objects.get(key(database, text(row[9]), text(row[10])));
          if (selected) object.dependencies.add(selected);
          else prerequisites.add(multipleDatabases ? `${quote(database)}.${parent}` : parent);
        }
        object.batches.push(`SET ANSI_NULLS ${bit(row[7]) ? "ON" : "OFF"};\nSET QUOTED_IDENTIFIER ${bit(row[8]) ? "ON" : "OFF"};`, moduleBatch(source.source, kind, identity, parent));
        if (parent && bit(row[11])) object.batches.push(`DISABLE TRIGGER ${identity} ON ${parent};`);
      }
      const edges = rows(await query(database, sqlServerObjectDependenciesSql({ schema, objectName: name })), "direction object_schema object_name object_class caller_dependent object_database object_server");
      for (const [direction, owner, entity, objectClass, caller, db, server] of edges) {
        if (direction === "REFERENCED_BY" && objectClass !== "OBJECT_OR_COLUMN") continue;
        const outgoing = direction === "DEPENDS_ON";
        if (!outgoing && direction !== "REFERENCED_BY") throw new Error("Unknown SQL Server dependency direction");
        const label = [server, db ?? (multipleDatabases ? database : null), owner, text(entity)]
          .filter((part) => part != null)
          .map((part) => quote(text(part)))
          .join(".");
        if (outgoing && (bit(caller) || (!owner && objectClass === "OBJECT_OR_COLUMN"))) throw new Error(`Cannot resolve dependency ${label}`);
        const selected = objectClass === "OBJECT_OR_COLUMN" && server == null && typeof owner === "string" ? objects.get(key(db == null ? database : text(db), owner, text(entity))) : undefined;
        if (selected) {
          // Computed columns and checks can reference other columns of their own table.
          if (selected === object && kind === "table") continue;
          if (outgoing) object.dependencies.add(selected);
          else selected.dependencies.add(object);
        } else if (outgoing) prerequisites.add(label);
      }
    } catch (error) {
      throw new Error(`${identity}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  // Prefer parent-first creation even though FK installation is a separate phase. Only relax an FK edge that would close a cycle.
  for (const object of objects.values()) {
    for (const fk of object.foreignKeys) {
      const parent = objects.get(fk.parent);
      if (!parent) prerequisites.add(multipleDatabases ? `${quote(object.database)}.${fk.parentLabel}` : fk.parentLabel);
      else if (!reaches(parent, object)) object.dependencies.add(parent);
    }
  }
  const batches: string[] = [];
  let currentDatabase: string | undefined;
  function append(database: string, statements: string[]) {
    if (!statements.length) return;
    if (multipleDatabases && currentDatabase !== database) batches.push(`USE ${quote(database)};`);
    currentDatabase = database;
    batches.push(...statements);
  }
  const pending = new Set(objects.values());
  while (pending.size) {
    const ready = Array.from(pending).find((object) => Array.from(object.dependencies).every((dependency) => !pending.has(dependency)));
    if (!ready) throw new Error(`SQL Server expression dependency cycle prevents creation of ${Array.from(pending, (object) => object.identity).join(", ")}`);
    append(ready.database, ready.batches);
    pending.delete(ready);
  }
  for (const object of objects.values())
    append(
      object.database,
      object.foreignKeys.map((fk) => fk.sql),
    );
  const header = Array.from(prerequisites, (label) => `-- Requires existing ${label.replace(/[\r\n\u0085\u2028\u2029]/g, " ")}\n`).join("");
  return header + joinSqlStatementsForScript(batches, "sqlserver") + "\nGO\n";
}
