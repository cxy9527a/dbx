use super::{agent_execute_query_params, db, sqlserver_ident, sqlserver_n_string, QueryExecutionOptions};
use crate::data::transfer::{sqlserver_object_ddl_from_result, sqlserver_object_source_query, TransferObjectKind};
use db::ObjectSourceKind::{self, Sequence, Synonym, Type};
use std::time::Duration;

pub(super) fn handles(kind: &ObjectSourceKind) -> bool {
    matches!(kind, Sequence | Synonym | Type)
}

fn catalog_kind(kind: &str) -> bool {
    ["SEQUENCE", "SYNONYM", "TYPE"].iter().any(|k| kind.eq_ignore_ascii_case(k))
}

pub(super) fn requested(kinds: Option<&[String]>) -> bool {
    kinds.is_none_or(|kinds| kinds.is_empty() || kinds.iter().any(|kind| catalog_kind(kind)))
}

pub(super) async fn legacy_query(
    agent: &db::agent_driver::PooledAgentClient,
    database: &str,
    sql: &str,
    timeout: Option<Duration>,
) -> Result<db::QueryResult, String> {
    let params = agent_execute_query_params(sql, Some(database), None, QueryExecutionOptions::default());
    agent.lock().await.execute_query_with_timeout(params, timeout).await
}

pub(super) async fn legacy_objects(
    agent: &db::agent_driver::PooledAgentClient,
    database: &str,
    schema: &str,
    kinds: Option<&[String]>,
    filter: Option<&str>,
    timeout: Option<Duration>,
) -> Result<Vec<db::ObjectInfo>, String> {
    // Preserve JDBC's relation and routine discovery, including its SQL Server 2000 path.
    let mut objects = if kinds.is_some_and(|ks| !ks.is_empty() && ks.iter().all(|k| catalog_kind(k))) {
        Vec::new()
    } else {
        agent.lock().await.list_objects_constrained(database, schema, filter, None, None, kinds, timeout).await?
    };
    let catalog = db::sqlserver::sqlserver_list_objects_sql(schema, true);
    let sql = format!("IF OBJECT_ID(N'sys.types') IS NOT NULL EXEC({})", sqlserver_n_string(&catalog));
    let result = legacy_query(agent, database, &sql, timeout).await?;
    if result.has_more || result.truncated {
        return Err("Incomplete SQL Server schema object list".into());
    }
    for row in result.rows {
        let [name, kind, created, updated, comment, owner] = row.as_slice() else {
            return Err("Unexpected SQL Server schema object metadata".into());
        };
        objects.push(db::ObjectInfo {
            name: name.as_str().ok_or("Missing catalog name")?.into(),
            object_type: kind.as_str().ok_or("Missing catalog kind")?.into(),
            schema: Some(owner.as_str().ok_or("Missing catalog schema")?.into()),
            created_at: created.as_str().map(str::to_owned),
            updated_at: updated.as_str().map(str::to_owned),
            comment: comment.as_str().map(str::to_owned),
            valid: None,
            signature: None,
            custom_type_kind: None,
            has_members: None,
            parent_schema: None,
            parent_name: None,
            trigger: None,
            xugu_type_members_expandable: None,
        });
    }
    Ok(objects)
}

pub(super) fn source_query(schema: &str, name: &str, kind: &ObjectSourceKind) -> Result<String, String> {
    let select = match kind {
        Sequence => return sqlserver_object_source_query(&TransferObjectKind::Sequence, schema, name),
        Synonym => db::sqlserver::sqlserver_synonym_target_sql(),
        Type => include_str!("sqlserver_type_source.sql"),
        _ => return Err("Unsupported SQL Server catalog object".into()),
    };
    Ok(format!(
        "DECLARE @P1 sysname, @P2 sysname; SET @P1 = {}; SET @P2 = {};\n{select}",
        sqlserver_n_string(schema),
        sqlserver_n_string(name)
    ))
}

fn comment(text: &str) -> String {
    text.replace('\r', "\n").split('\n').map(|line| format!("-- {line}")).collect::<Vec<_>>().join("\n")
}

pub(super) fn source(
    result: db::QueryResult,
    schema: &str,
    name: &str,
    kind: ObjectSourceKind,
) -> Result<db::ObjectSource, String> {
    let qualified = format!("{}.{}", sqlserver_ident(schema), sqlserver_ident(name));
    if result.truncated || result.has_more || !result.deferred_large_value_cells.is_empty() {
        return Err(format!("Incomplete catalog metadata for {qualified}"));
    }
    let first = result
        .rows
        .first()
        .ok_or_else(|| format!("SQL Server {kind:?} {qualified} was not found or is not visible"))?;
    let source = match kind {
        Sequence => sqlserver_object_ddl_from_result(&result, schema, name, &TransferObjectKind::Sequence)?,
        Synonym => {
            let [owner, target, ty, base] = first.as_slice() else { return Err("Incomplete synonym metadata".into()) };
            let base = base.as_str().ok_or("Missing synonym base object name")?;
            let ddl = format!("CREATE SYNONYM {qualified} FOR {base};");
            match (owner.as_str(), target.as_str(), ty.as_str().map(str::trim)) {
                (Some(s), Some(n), Some(ty)) => format!(
                    "{}\n{ddl}",
                    comment(&format!(
                        "Local {} {}.{}",
                        if ty == "V" { "view" } else { "table" },
                        sqlserver_ident(s),
                        sqlserver_ident(n)
                    ))
                ),
                _ => ddl,
            }
        }
        Type => {
            let mut lines = Vec::new();
            for row in &result.rows {
                lines.push(comment(row.first().and_then(|v| v.as_str()).ok_or("Missing type properties")?));
            }
            if let Some(ddl) = first.get(1).and_then(|v| v.as_str()) {
                lines.push(ddl.into());
            } else if first.len() == 2 {
                lines.push("-- Complete CREATE TYPE DDL is unavailable for these catalog properties.".into());
            }
            lines.join("\n")
        }
        _ => return Err("Unsupported SQL Server catalog object".into()),
    };
    Ok(db::ObjectSource {
        name: name.into(),
        schema: Some(schema.into()),
        object_type: kind,
        source,
        editable: Some(false),
        routine_parameters: None,
        trigger: None,
    })
}
