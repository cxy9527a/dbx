use dbx_core::connection::AppState;
use dbx_core::query::{
    begin_manual_transaction, execute_in_manual_transaction_with_options, execute_multi_core_with_options_for_client,
    rollback_manual_transaction, ExecuteMultiResult, ManualTransactionExecutionOptions, QueryExecutionMode,
    QueryExecutionOptions,
};
use serde_json::{json, Value};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

struct Fixture {
    state: AppState,
    database: String,
    _dir: tempfile::TempDir,
}

impl Fixture {
    async fn open() -> Self {
        let port: u16 =
            std::env::var("DBX_STATISTICS_TEST_PORT").expect("explicit loopback test port").parse().unwrap();
        let database = std::env::var("DBX_STATISTICS_TEST_DATABASE").expect("dedicated test database");
        assert!(database.starts_with("DbxAccept_") && port != 1433 && port != 0);
        let dir = tempfile::tempdir().unwrap();
        let storage = dbx_core::persistence::test_storage::open(&dir.path().join("state.db")).await.unwrap();
        let state = AppState::new(storage);
        let config = serde_json::from_value(json!({"id":"stats","name":"stats","db_type":"sqlserver","host":"127.0.0.1","port":port,"username":"","password":"","url_params":"sqlserverAuth=windows;trustServerCertificate=true","database":database,"query_timeout_secs":15,"keepalive_interval_secs":0})).unwrap();
        state.configs.write().await.insert("stats".into(), config);
        Self { state, database, _dir: dir }
    }

    async fn run(&self, txn: Option<&str>, sql: &str, statistics: bool) -> Result<Vec<ExecuteMultiResult>, String> {
        if let Some(id) = txn {
            return execute_in_manual_transaction_with_options(
                &self.state,
                id,
                sql,
                &self.database,
                None,
                ManualTransactionExecutionOptions {
                    sql_server_statistics: statistics,
                    max_rows: Some(100),
                    ..Default::default()
                },
            )
            .await;
        }
        execute_multi_core_with_options_for_client(
            &self.state,
            "stats",
            &self.database,
            sql,
            None,
            None,
            self.options(statistics),
        )
        .await
    }

    fn options(&self, statistics: bool) -> QueryExecutionOptions {
        QueryExecutionOptions {
            client_session_id: Some("stats-tab".into()),
            max_rows: Some(100),
            execution_mode: if statistics {
                QueryExecutionMode::SqlServerStatistics
            } else {
                QueryExecutionMode::Simple
            },
            ..Default::default()
        }
    }

    async fn ok(&self, txn: Option<&str>, sql: &str, statistics: bool) -> Vec<ExecuteMultiResult> {
        let results = self.run(txn, sql, statistics).await.unwrap();
        assert!(results.iter().all(|r| !r.execution_error), "{results:?}");
        results
    }

    async fn settings(&self, txn: Option<&str>) -> (bool, bool) {
        let results = self.ok(txn, "DBCC USEROPTIONS WITH NO_INFOMSGS", false).await;
        let rows = results.iter().find(|r| !r.server_message && r.result.columns.len() == 2).unwrap();
        let has = |key| rows.result.rows.iter().any(|r| r[0] == key && r[1] == "SET");
        (has("statistics io"), has("statistics time"))
    }
}

fn rows<'a>(results: &'a [ExecuteMultiResult], col: &str) -> &'a Vec<Vec<Value>> {
    &results
        .iter()
        .find(|r| !r.server_message && r.result.columns.first().is_some_and(|name| name == col))
        .unwrap()
        .result
        .rows
}

#[tokio::test]
#[ignore = "requires a dedicated DbxAccept_ database and explicit loopback port with Windows authentication"]
async fn statistics_on_the_tab_and_manual_transaction_sessions() {
    let f = Fixture::open().await;
    for manual in [false, true] {
        let txn = if manual {
            Some(begin_manual_transaction(&f.state, "stats", &f.database, None, None).await.unwrap())
        } else {
            None
        };
        let id = txn.as_deref();
        f.ok(id, "CREATE TABLE #stat (n int PRIMARY KEY); INSERT INTO #stat VALUES (0)", false).await;
        if !manual {
            f.ok(id, "BEGIN TRANSACTION", false).await;
        }
        let before = rows(&f.ok(id, "SELECT @@SPID AS spid, @@TRANCOUNT", false).await, "spid").clone();
        for (n, (io, time)) in [(false, false), (true, false), (false, true), (true, true)].into_iter().enumerate() {
            let onoff = |value| if value { "ON" } else { "OFF" };
            f.ok(id, &format!("SET STATISTICS IO {}; SET STATISTICS TIME {}", onoff(io), onoff(time)), false).await;
            let result = f.ok(id, &format!("INSERT INTO #stat VALUES ({});\nGO\nPRINT 'statistics-user-marker'; SELECT COUNT(*) AS total FROM #stat; SELECT @@SPID AS spid, @@TRANCOUNT",n+1), true).await;
            assert_eq!(rows(&result, "total"), &vec![vec![json!(n + 2)]]);
            assert_eq!(rows(&result, "spid"), &before);
            let messages: Vec<_> = result
                .iter()
                .flat_map(|r| {
                    r.result
                        .messages
                        .iter()
                        .map(|m| m.message.as_str())
                        .chain(r.result.rows.iter().filter(|_| r.server_message).filter_map(|row| row[0].as_str()))
                })
                .collect();
            assert!(
                messages.iter().any(|s| s.contains("logical reads")) && messages.iter().any(|s| s.contains("CPU time")),
                "{messages:?}"
            );
            assert_eq!(messages.iter().filter(|s| s.contains("statistics-user-marker")).count(), 1);
            assert!(!messages.iter().any(|s| s.contains("DBX statistics INFO probe")));
            assert_eq!(f.settings(id).await, (io, time));
        }
        if let Some(txn) = id {
            rollback_manual_transaction(&f.state, txn).await.unwrap();
        } else {
            f.ok(None, "SET STATISTICS IO OFF", false).await;
            let failure = f
                .run(None, "SELECT COUNT(*) AS total FROM #stat\nGO\nRAISERROR ('user statistics failure',16,1)", true)
                .await
                .unwrap();
            assert_eq!(rows(&failure, "total"), &vec![vec![json!(5)]]);
            assert!(failure.iter().any(
                |r| r.execution_error && r.result.rows[0][0].as_str().unwrap().contains("user statistics failure")
            ));
            assert_eq!(f.settings(None).await, (false, true));
            assert_eq!(rows(&f.ok(None, "SELECT @@SPID AS spid, @@TRANCOUNT", false).await, "spid"), &before);
            f.ok(None, "ROLLBACK; SET STATISTICS TIME OFF", false).await;
        }
    }
    let txn = begin_manual_transaction(&f.state, "stats", &f.database, None, None).await.unwrap();
    let error = f.run(Some(&txn), "RAISERROR ('user statistics failure',16,1)", true).await.unwrap_err();
    assert!(error.contains("rolled_back") && error.contains("user statistics failure"), "{error}");
    assert!(!f.state.transaction_sessions.read().await.contains_key(&txn));

    let key = f.state.get_or_create_pool_for_session("stats", Some(&f.database), Some("stats-tab")).await.unwrap();
    let token = CancellationToken::new();
    let cancelled = execute_multi_core_with_options_for_client(
        &f.state,
        "stats",
        &f.database,
        "WAITFOR DELAY '00:00:10'; SELECT 1",
        None,
        Some(token.clone()),
        f.options(true),
    );
    let (_, result) = tokio::join!(
        async {
            tokio::time::sleep(Duration::from_secs(1)).await;
            token.cancel();
        },
        cancelled
    );
    assert!(result.unwrap().iter().any(|r| r.execution_error));
    assert!(f.state.pool_handle(&key).await.is_none());
    assert_eq!(f.settings(None).await, (false, false));
}
