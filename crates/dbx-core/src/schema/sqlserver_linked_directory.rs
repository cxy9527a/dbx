use super::{db, Arc, PoolKind};
use serde_json::Value;

pub(super) const LINKED_BROWSE_UNSUPPORTED: &str = "This driver does not support browsing linked servers.";
pub(super) const LEGACY_SQL: &str =
    "SELECT srvname AS name, srvproduct AS product, providername AS provider, datasource AS data_source \
    FROM master.dbo.sysservers WHERE srvid <> 0 AND isremote = 0 ORDER BY srvname";

pub(super) fn native_linked_server_pool(
    pool: Option<PoolKind>,
) -> Result<Arc<tokio::sync::Mutex<db::sqlserver::SqlServerClient>>, String> {
    match pool {
        Some(PoolKind::SqlServer(client)) => Ok(client),
        Some(_) => Err(LINKED_BROWSE_UNSUPPORTED.into()),
        None => Err("Connection not found".into()),
    }
}

pub(super) fn linked_servers(result: db::QueryResult) -> Result<Vec<db::LinkedServerInfo>, String> {
    if result.truncated || result.has_more || !result.deferred_large_value_cells.is_empty() {
        return Err("The linked server list is incomplete.".into());
    }
    let expected = ["name", "product", "provider", "data_source"];
    if result.columns.len() != expected.len()
        || !result.columns.iter().zip(expected).all(|(column, alias)| column.eq_ignore_ascii_case(alias))
    {
        return Err("Unexpected columns in the linked server list.".into());
    }
    fn optional_text(cell: &Value) -> Result<Option<String>, String> {
        match cell {
            Value::String(text) => Ok((!text.trim().is_empty()).then(|| text.clone())),
            Value::Null => Ok(None),
            _ => Err("Unexpected value in the linked server list.".into()),
        }
    }
    result
        .rows
        .iter()
        .map(|row| {
            let [name, product, provider, data_source] = row.as_slice() else {
                return Err("Incomplete row in the linked server list.".into());
            };
            Ok(db::LinkedServerInfo {
                name: optional_text(name)?.ok_or("Missing name in the linked server list.")?,
                product: optional_text(product)?,
                provider: optional_text(provider)?,
                data_source: optional_text(data_source)?,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::agent_driver::{AgentDriverClient, AgentLaunchSpec, AgentRuntimeClient};
    use crate::schema::{
        list_sqlserver_linked_server_catalogs_core, list_sqlserver_linked_server_schemas_core,
        list_sqlserver_linked_server_tables_core, list_sqlserver_linked_servers_core, list_tables_core, AppState,
        ConnectionConfig,
    };
    use serde_json::json;

    #[test]
    fn rejects_partial_or_unexpected_directory_data_even_with_zero_rows() {
        let valid = json!({"columns":["name","product","provider","data_source"], "rows":[], "affected_rows":0, "execution_time_ms":1});
        for patch in [
            json!({"has_more":true}),
            json!({"truncated":true}),
            json!({"columns":["name"]}),
            json!({"columns":["name","provider","product","data_source"]}),
            json!({"rows":[["Reporting"]]}),
            json!({"rows":[[null,null,null,null]]}),
            json!({"rows":[["Reporting",false,null,null]]}),
        ] {
            let mut result = valid.clone();
            result.as_object_mut().unwrap().extend(patch.as_object().unwrap().clone());
            assert!(linked_servers(serde_json::from_value(result).unwrap()).is_err(), "{patch}");
        }
    }

    #[tokio::test]
    async fn legacy_directory_reads_only_the_catalog_and_propagates_denial() {
        let directory = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&directory.path().join("storage.db")).await.unwrap();
        let state = AppState::new_with_plugin_and_agent_dir_and_app_version(
            storage,
            directory.path().join("plugins"),
            directory.path().join("agents"),
            "test",
        );
        let config: ConnectionConfig = serde_json::from_value(json!({"id":"fixture", "name":"Catalog fixture", "db_type":"sqlserver", "driver_profile":"sqlserver-legacy", "host":"fixture.invalid", "port":1433, "username":"reader", "password":""})).unwrap();
        state.configs.write().await.insert("fixture".into(), config);
        let python = if cfg!(windows) { "python" } else { "python3" };
        let script = r#"import json, sys
print(json.dumps({'ready': True}), flush=True)
reads = 0
for line in sys.stdin:
    req = json.loads(line)
    reply = {'jsonrpc':'2.0', 'id':req['id']}
    if req['method'] == 'handshake':
        reply['result'] = {'protocolVersion':2, 'agentProtocolVersion':2, 'capabilities':['multi_session']}
    elif req['method'] == 'execute_query' and ' '.join(req['params']['sql'].lower().split()) == 'select srvname as name, srvproduct as product, providername as provider, datasource as data_source from master.dbo.sysservers where srvid <> 0 and isremote = 0 order by srvname':
        reads += 1
        if reads == 1:
            reply['error'] = {'code':-1, 'message':'SELECT permission was denied on sysservers (229)'}
        else:
            rows = [['West Hub', None, 'Fixture provider', 'Warehouse']] if reads == 2 else []
            reply['result'] = {'columns':['NAME','PRODUCT','PROVIDER','DATA_SOURCE'], 'rows':rows, 'affected_rows':0, 'execution_time_ms':1}
    else:
        reply['error'] = {'code':-1, 'message':'Unexpected metadata request'}
    print(json.dumps(reply), flush=True)
"#;
        let runtime = AgentRuntimeClient::spawn(AgentLaunchSpec::new(python).with_args(["-u", "-c", script]), "test")
            .await
            .unwrap();
        runtime.increment_session_count();
        state
            .update_connection_pools(|pools| {
                pools.insert(
                    "fixture".into(),
                    PoolKind::agent(AgentDriverClient::shared_session(runtime.clone(), "reader".into())),
                );
            })
            .await;
        assert!(list_sqlserver_linked_servers_core(&state, "fixture")
            .await
            .unwrap_err()
            .contains("permission was denied"));
        let servers = list_sqlserver_linked_servers_core(&state, "fixture").await.unwrap();
        assert_eq!(
            serde_json::to_value(servers).unwrap(),
            json!([{"name":"West Hub", "product":null, "provider":"Fixture provider", "data_source":"Warehouse"}])
        );
        assert!(list_sqlserver_linked_servers_core(&state, "fixture").await.unwrap().is_empty());
        let unsupported = LINKED_BROWSE_UNSUPPORTED;
        assert_eq!(
            list_sqlserver_linked_server_catalogs_core(&state, "fixture", "West Hub").await.unwrap_err(),
            unsupported
        );
        assert_eq!(
            list_sqlserver_linked_server_schemas_core(&state, "fixture", "West Hub", "Warehouse").await.unwrap_err(),
            unsupported
        );
        assert_eq!(
            list_sqlserver_linked_server_tables_core(
                &state,
                "fixture",
                "West Hub",
                "Warehouse",
                "dbo",
                None,
                None,
                None
            )
            .await
            .unwrap_err(),
            unsupported
        );
        let schema = "__dbx_sqlserver_linked__:West%20Hub|Warehouse|dbo";
        assert_eq!(
            list_tables_core(&state, "fixture", "master", schema, None, None, None, None, None).await.unwrap_err(),
            unsupported
        );
        runtime.kill();
    }
}
