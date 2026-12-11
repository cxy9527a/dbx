use dbx_core::connection::AppState;
use dbx_core::db::{sqlserver, QueryResult};
use dbx_core::models::connection::ConnectionConfig;
use dbx_core::schema::get_table_ddl_core;
use std::time::Duration;

const TABLE: &str = "DbxAccept_t]";
const FIXTURE: &str = r#"
CREATE TABLE dbo.DbxAccept_parent (id int PRIMARY KEY);
INSERT INTO dbo.DbxAccept_parent VALUES (1);
CREATE TABLE dbo.[DbxAccept_t]]] (
    id int NOT NULL, [z,] int NOT NULL, [a]]b] int NOT NULL, token int NULL, amount int NOT NULL
        CONSTRAINT [DbxAccept_ck]]trusted] CHECK (amount >= 0),
    flag int NOT NULL, parent int NULL, doubled AS (amount * 2) PERSISTED,
    CONSTRAINT DbxAccept_pk PRIMARY KEY NONCLUSTERED (id),
    CONSTRAINT [DbxAccept_uq]]pair] UNIQUE CLUSTERED ([a]]b] DESC, [z,] ASC),
    CONSTRAINT DbxAccept_uq_amount UNIQUE NONCLUSTERED ([z,] DESC, amount),
    CONSTRAINT DbxAccept_ck_disabled CHECK (flag = 1),
    CONSTRAINT DbxAccept_fk FOREIGN KEY (parent) REFERENCES dbo.DbxAccept_parent(id) ON DELETE CASCADE
);
ALTER TABLE dbo.[DbxAccept_t]]] NOCHECK CONSTRAINT DbxAccept_ck_disabled;
ALTER TABLE dbo.[DbxAccept_t]]] WITH NOCHECK ADD CONSTRAINT DbxAccept_ck_untrusted CHECK (amount < 100);
ALTER TABLE dbo.[DbxAccept_t]]] ADD CONSTRAINT DbxAccept_ck_repl CHECK NOT FOR REPLICATION (amount <> 5);
CREATE UNIQUE INDEX [DbxAccept_ix]]filtered] ON dbo.[DbxAccept_t]]] (token DESC) INCLUDE (flag) WHERE token IS NOT NULL;
"#;

const CATALOG: &str = r#"
DECLARE @id int = OBJECT_ID(N'dbo.[DbxAccept_t]]]');
SELECT 'CHECK' AS kind, name, COL_NAME(parent_object_id, parent_column_id) AS col, definition,
       CONVERT(int,is_disabled), CONVERT(int,is_not_trusted), CONVERT(int,is_not_for_replication)
FROM sys.check_constraints WHERE parent_object_id = @id
UNION ALL
SELECT COALESCE(k.type, 'IX'), i.name, c.name, i.type_desc COLLATE DATABASE_DEFAULT + COALESCE(N' ' + i.filter_definition, N''),
       CONVERT(int,ic.key_ordinal), CONVERT(int,ic.is_descending_key), CONVERT(int,ic.is_included_column)
FROM sys.indexes i JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
LEFT JOIN sys.key_constraints k ON k.parent_object_id = i.object_id AND k.unique_index_id = i.index_id
WHERE i.object_id = @id
UNION ALL SELECT 'FK', name, NULL, delete_referential_action_desc, NULL, NULL, NULL FROM sys.foreign_keys WHERE parent_object_id = @id
UNION ALL SELECT 'COMPUTED', name, NULL, definition, CONVERT(int,is_persisted), NULL, NULL FROM sys.computed_columns WHERE object_id = @id
ORDER BY 1, 2, 5, 3;
"#;

async fn exercise(client: &mut sqlserver::SqlServerClient, state: &AppState, database: &str) -> Result<(), String> {
    sqlserver::execute_batch(client, FIXTURE).await?;
    let before: QueryResult = sqlserver::execute_query(client, CATALOG).await?;
    assert_eq!(before.rows.len(), 13, "fixture must cover all rules and key parts");
    let ddl = get_table_ddl_core(state, "accept", database, "dbo", TABLE, None).await?;
    sqlserver::execute_batch(client, "DROP TABLE dbo.[DbxAccept_t]]]").await?;
    sqlserver::execute_batch(client, &ddl).await.map_err(|error| format!("{error}\n{ddl}"))?;
    let after = sqlserver::execute_query(client, CATALOG).await?;
    assert_eq!(before.rows, after.rows, "catalog mismatch after replaying {ddl}");

    let insert = "INSERT INTO dbo.[DbxAccept_t]]] (id,[z,],[a]]b],token,amount,flag,parent) VALUES";
    // A disabled check permits flag=0. The filtered unique index permits two NULLs.
    sqlserver::execute_batch(client, &format!("{insert} (1,1,2,NULL,1,0,1),(2,2,3,NULL,1,0,1),(3,3,4,77,1,0,1)"))
        .await?;
    for (values, rule) in [
        ("(4,1,2,NULL,2,1,1)", "DbxAccept_uq]pair"),
        ("(4,1,8,NULL,1,1,1)", "DbxAccept_uq_amount"),
        ("(4,8,8,77,2,1,1)", "DbxAccept_ix]filtered"),
        ("(4,8,8,NULL,-1,1,1)", "DbxAccept_ck]trusted"),
        ("(4,8,8,NULL,100,1,1)", "DbxAccept_ck_untrusted"),
        ("(4,8,8,NULL,5,1,1)", "DbxAccept_ck_repl"),
    ] {
        let error = sqlserver::execute_batch(client, &format!("{insert} {values}")).await.expect_err(rule);
        assert!(error.contains(rule), "expected {rule}, got {error}");
    }
    Ok(())
}

#[tokio::test]
#[ignore = "requires an explicit writable SQL Server host and port"]
async fn normal_table_ddl_round_trips_check_unique_and_independent_index() {
    let host = std::env::var("DBX_LIVE_SQLSERVER_HOST").expect("explicit SQL Server host");
    let port = std::env::var("DBX_LIVE_SQLSERVER_PORT").expect("explicit port").parse::<u16>().unwrap();
    let user = std::env::var("DBX_LIVE_SQLSERVER_USER").unwrap_or_default();
    let password = std::env::var("DBX_LIVE_SQLSERVER_PASSWORD").unwrap_or_default();
    let params = std::env::var("DBX_LIVE_SQLSERVER_URL_PARAMS").ok();
    let database = format!("DbxAccept_{}", uuid::Uuid::new_v4().simple());
    let dir = tempfile::tempdir().unwrap();
    let state = AppState::new(dbx_core::persistence::test_storage::open(&dir.path().join("test.db")).await.unwrap());
    let config: ConnectionConfig = serde_json::from_value(serde_json::json!({
        "id": "accept", "name": "accept", "db_type": "sqlserver", "host": host, "port": port,
        "database": database, "username": user, "password": password, "url_params": params
    }))
    .unwrap();
    state.configs.write().await.insert("accept".into(), config);
    let mut client =
        sqlserver::connect(&host, port, &user, &password, Some("master"), params.as_deref(), Duration::from_secs(12))
            .await
            .unwrap();
    sqlserver::execute_batch(&mut client, &format!("CREATE DATABASE [{database}]")).await.unwrap();
    // Keep cleanup outside the exercising task so assertion failures release its connections too.
    let fixture = database.clone();
    let result = tokio::spawn(async move {
        sqlserver::execute_batch(&mut client, &format!("USE [{fixture}]")).await?;
        exercise(&mut client, &state, &fixture).await
    })
    .await;
    let mut cleanup =
        sqlserver::connect(&host, port, &user, &password, Some("master"), params.as_deref(), Duration::from_secs(12))
            .await
            .unwrap();
    sqlserver::execute_batch(
        &mut cleanup,
        &format!("ALTER DATABASE [{database}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [{database}]"),
    )
    .await
    .unwrap();
    result.unwrap().unwrap();
}
