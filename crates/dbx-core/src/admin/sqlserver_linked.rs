//! SQL Server linked server details, login mappings, provider list, connection test and the
//! typed write path. Reads stay side-effect free; writes never travel through the query path.

use std::fmt::Write as _;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::connection::{
    connection_configs_session_credentials_compatible, sqlserver_uses_legacy_driver, task_client_session_id, AppState,
    PoolKind,
};
use crate::db;
use crate::db::sqlserver::{SqlServerLinkedWriteResult, SqlServerSecurityOutcome, SqlServerSession};
use crate::models::connection::DatabaseType;
use crate::query::{agent_execute_query_params, QueryExecutionOptions};
use crate::schema::agent_metadata_timeout;

const BATCH_TIMEOUT: Duration = Duration::from_secs(60);
const MASK: &str = "********";

const DETAILS_SQL: &str = "\
SELECT s.name, s.product, s.provider, s.data_source, s.location, \
       CASE WHEN s.provider_string IS NULL THEN NULL ELSE N'********' END AS provider_string, s.catalog, \
       s.is_data_access_enabled, s.is_remote_login_enabled, s.is_rpc_out_enabled, \
       s.is_collation_compatible, s.uses_remote_collation, s.collation_name, s.connect_timeout, s.query_timeout, \
       CONVERT(varchar(33), s.modify_date, 126) AS modify_date \
FROM sys.servers AS s WHERE s.name = {name} AND s.is_linked = 1;";

const LOGINS_SQL: &str = "\
SELECT l.local_principal_id, l.uses_self_credential, l.remote_name, p.name AS local_login \
FROM sys.linked_logins AS l \
LEFT JOIN sys.server_principals AS p ON p.principal_id = l.local_principal_id \
WHERE l.server_id = (SELECT s.server_id FROM sys.servers AS s WHERE s.name = {name} AND s.is_linked = 1) \
ORDER BY l.local_principal_id;";

const PROMOTION_COLUMN_EXISTS: &str = "EXISTS (SELECT 1 FROM sys.all_columns \
    WHERE object_id = OBJECT_ID(N'sys.servers') AND name = N'is_remote_proc_transaction_promotion_enabled')";

const PROVIDERS_SQL: &str = "EXEC sys.sp_enum_oledb_providers;";

const TEST_SQL: &str = "EXEC sys.sp_testlinkedserver @servername = {name};";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SqlServerLinkedServerStatus {
    Available,
    Unsupported,
    Denied,
    Error,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlServerLinkedServerOptions {
    pub data_access: bool,
    pub remote_login: bool,
    pub rpc: bool,
    pub rpc_out: bool,
    pub remote_proc_transaction_promotion: Option<bool>,
    pub collation_compatible: bool,
    pub uses_remote_collation: bool,
    pub collation_name: Option<String>,
    pub connect_timeout: Option<i64>,
    pub query_timeout: Option<i64>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlServerLinkedServerLogin {
    pub local_login: Option<String>,
    pub uses_self_credential: bool,
    pub remote_name: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlServerLinkedServerProvider {
    pub name: String,
    pub parse_name: Option<String>,
    pub description: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlServerLinkedServerDetails {
    pub status: SqlServerLinkedServerStatus,
    pub reason: Option<String>,
    pub name: String,
    pub product: Option<String>,
    pub provider: Option<String>,
    pub data_source: Option<String>,
    pub location: Option<String>,
    pub provider_string: Option<String>,
    pub catalog: Option<String>,
    pub modify_date: Option<String>,
    pub options: SqlServerLinkedServerOptions,
    pub logins: Vec<SqlServerLinkedServerLogin>,
    pub logins_reason: Option<String>,
    pub providers: Vec<SqlServerLinkedServerProvider>,
    pub providers_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlServerLinkedServerTest {
    pub status: SqlServerLinkedServerStatus,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "status", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum SqlServerLinkedServerOutcome {
    Applied,
    Rejected { reason: String },
    ServerError { code: u32, message: Option<String>, completed_operations: Option<usize> },
    EncryptionRequired,
    Unknown,
}

// Deliberately not Debug or Serialize: remote passwords and provider strings can carry credentials.
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum SqlServerLinkedServerRequest {
    Create {
        name: String,
        #[serde(default)]
        product: Option<String>,
        #[serde(default)]
        provider: Option<String>,
        #[serde(default)]
        data_source: Option<String>,
        #[serde(default)]
        location: Option<String>,
        #[serde(default)]
        provider_string: Option<String>,
        #[serde(default)]
        catalog: Option<String>,
        #[serde(default)]
        logins: Vec<LoginMapping>,
        #[serde(default)]
        options: Vec<OptionChange>,
    },
    SaveLogins {
        name: String,
        #[serde(default)]
        logins: Vec<LoginMapping>,
    },
    SaveOptions {
        name: String,
        #[serde(default)]
        options: Vec<OptionChange>,
    },
    Drop {
        name: String,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LoginMapping {
    /// `None` maps every local login that has no explicit mapping.
    #[serde(default)]
    local_login: Option<String>,
    #[serde(default)]
    remove: bool,
    #[serde(default = "default_true")]
    uses_self: bool,
    #[serde(default)]
    without_security_context: bool,
    #[serde(default)]
    remote_user: Option<String>,
    #[serde(default)]
    remote_password: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OptionChange {
    name: LinkedServerOption,
    value: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LinkedServerOption {
    DataAccess,
    Rpc,
    RpcOut,
    RemoteProcTransactionPromotion,
    UseRemoteCollation,
    CollationName,
    ConnectTimeout,
    QueryTimeout,
    CollationCompatible,
}

fn default_true() -> bool {
    true
}

pub async fn sqlserver_linked_server_details(
    state: &AppState,
    connection_id: &str,
    server: &str,
) -> SqlServerLinkedServerDetails {
    let mut details = SqlServerLinkedServerDetails {
        status: SqlServerLinkedServerStatus::Error,
        reason: None,
        name: server.trim().to_string(),
        product: None,
        provider: None,
        data_source: None,
        location: None,
        provider_string: None,
        catalog: None,
        modify_date: None,
        options: SqlServerLinkedServerOptions::default(),
        logins: Vec::new(),
        logins_reason: None,
        providers: Vec::new(),
        providers_reason: None,
    };
    let Ok(name) = name_literal(server) else {
        details.reason = Some("Invalid linked server name.".to_string());
        return details;
    };

    let results = match run(state, connection_id, &DETAILS_SQL.replace("{name}", &name), 1).await {
        Ok(results) => results,
        Err(error) => {
            details.status = failure_status(&error);
            details.reason = Some(error);
            return details;
        }
    };
    let Some(row) = linked_server_row(&results, server.trim()) else {
        details.reason = Some(
            "Cannot confirm the linked server's properties. The link may be absent or not visible to this login."
                .into(),
        );
        return details;
    };
    details.status = SqlServerLinkedServerStatus::Available;
    details.product = row.text("product");
    details.provider = row.text("provider");
    details.data_source = row.text("data_source");
    details.location = row.text("location");
    details.provider_string = row.cell("provider_string").map(|_| MASK.to_owned());
    details.catalog = row.text("catalog");
    details.modify_date = row.text("modify_date");
    details.options = decode_server_options(&row);
    let promotion_sql = format!(
        "IF {PROMOTION_COLUMN_EXISTS} EXEC sys.sp_executesql \
         N'SELECT name, is_remote_proc_transaction_promotion_enabled AS promotion FROM sys.servers WHERE name = @target AND is_linked = 1', \
         N'@target nvarchar(128)', @target = {name};"
    );
    if let Ok(sets) = run(state, connection_id, &promotion_sql, 1).await {
        details.options.remote_proc_transaction_promotion = decode_promotion(&sets, server.trim());
    }

    match run(state, connection_id, &LOGINS_SQL.replace("{name}", &name), 1_000).await {
        Ok(results) => match decode_login_catalog(&results) {
            Some(logins) => details.logins = logins,
            None => {
                details.logins_reason =
                    Some("The login mapping catalog is incomplete or not visible to this login.".into())
            }
        },
        Err(error) => details.logins_reason = Some(error),
    }

    match run(state, connection_id, PROVIDERS_SQL, 1_000).await {
        Ok(results) => match decode_providers(&results) {
            Some(providers) => details.providers = providers,
            None => details.providers_reason = Some("The OLE DB provider catalog is incomplete or unavailable.".into()),
        },
        Err(error) => details.providers_reason = Some(error),
    }

    details
}

fn decode_providers(results: &[db::QueryResult]) -> Option<Vec<SqlServerLinkedServerProvider>> {
    let set = complete_catalog(results, &["Provider Name", "Parse Name", "Provider Description"])?;
    set.rows
        .iter()
        .map(|cells| {
            let row = Row { columns: &set.columns, cells };
            let name = row.cell("Provider Name")?.as_str()?.trim();
            if name.is_empty() {
                return None;
            }
            let optional =
                |key| row.cell(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
            Some(SqlServerLinkedServerProvider {
                name: name.to_owned(),
                parse_name: optional("Parse Name"),
                description: optional("Provider Description"),
            })
        })
        .collect()
}

fn decode_promotion(results: &[db::QueryResult], server: &str) -> Option<bool> {
    let set = complete_catalog(results, &["name", "promotion"])?;
    let [cells] = set.rows.as_slice() else { return None };
    let row = Row { columns: &set.columns, cells };
    if row.cell("name")?.as_str()? != server {
        return None;
    }
    match row.int("promotion")? {
        0 => Some(false),
        1 => Some(true),
        _ => None,
    }
}

fn decode_server_options(row: &Row<'_>) -> SqlServerLinkedServerOptions {
    let rpc = row.flag("is_remote_login_enabled");
    SqlServerLinkedServerOptions {
        data_access: row.flag("is_data_access_enabled"),
        remote_login: rpc,
        rpc,
        rpc_out: row.flag("is_rpc_out_enabled"),
        remote_proc_transaction_promotion: None,
        collation_compatible: row.flag("is_collation_compatible"),
        uses_remote_collation: row.flag("uses_remote_collation"),
        collation_name: row.text("collation_name"),
        connect_timeout: row.int("connect_timeout"),
        query_timeout: row.int("query_timeout"),
    }
}

pub async fn sqlserver_linked_server_test(
    state: &AppState,
    connection_id: &str,
    server: &str,
) -> SqlServerLinkedServerTest {
    let Ok(name) = name_literal(server) else {
        return SqlServerLinkedServerTest {
            status: SqlServerLinkedServerStatus::Error,
            message: Some("Invalid linked server name.".to_string()),
        };
    };
    match run(state, connection_id, &TEST_SQL.replace("{name}", &name), 1).await {
        Ok(_) => SqlServerLinkedServerTest { status: SqlServerLinkedServerStatus::Available, message: None },
        Err(error) => SqlServerLinkedServerTest { status: failure_status(&error), message: Some(error) },
    }
}

pub async fn apply_sqlserver_linked_server(
    state: &AppState,
    connection_id: &str,
    request: SqlServerLinkedServerRequest,
) -> SqlServerLinkedServerOutcome {
    match apply_batch(state, connection_id, &request).await {
        Ok(outcome) => outcome,
        Err(reason) => SqlServerLinkedServerOutcome::Rejected { reason },
    }
}

/// The statements dbx would run, with every secret replaced by a placeholder.
pub fn sqlserver_linked_server_script(request: &SqlServerLinkedServerRequest) -> Result<String, String> {
    build_statements(request, true).map(|batch| batch.statements)
}

async fn apply_batch(
    state: &AppState,
    connection_id: &str,
    request: &SqlServerLinkedServerRequest,
) -> Result<SqlServerLinkedServerOutcome, String> {
    let check_connection = || async {
        let configs = state.configs.read().await;
        let config = configs.get(connection_id).ok_or("Connection config not found")?;
        if config.read_only {
            return Err("Linked server changes are not allowed on a read-only connection.");
        }
        if config.db_type != DatabaseType::SqlServer || sqlserver_uses_legacy_driver(config) {
            return Err("Linked server changes require the native SQL Server driver; legacy drivers are unsupported.");
        }
        Ok(config.clone())
    };
    let original_config = check_connection().await?;
    let batch = build_statements(request, false)?;
    let carries_secret = !batch.parameters.is_empty();
    let sql = wrap(&batch)?;
    let session_id = task_client_session_id("sqlserver-linked-server", &uuid::Uuid::new_v4().to_string());
    let _cleanup = state
        .workload_session_pool_cleanup_guard(connection_id, Some("master"), &session_id)
        .await
        .ok_or("Could not reserve a dedicated SQL Server session.")?;
    let session = if carries_secret { SqlServerSession::PasswordChange } else { SqlServerSession::Configured(None) };
    let key = match state.get_or_create_sqlserver_security_pool(connection_id, &session_id, session).await {
        Ok(key) => key,
        Err(error) => {
            return Ok(map_connection_failure(SqlServerSecurityOutcome::connection_failed(&error, carries_secret)))
        }
    };
    let result = async {
        let client = match state.pool_handle(&key).await {
            Some(PoolKind::SqlServer(client)) => client,
            _ => return Err("A native SQL Server session is unavailable.".to_string()),
        };
        let mut client = client.lock().await;
        let current_config = check_connection().await?;
        if !connection_configs_session_credentials_compatible(&original_config, &current_config) {
            return Err("The SQL Server connection changed; reload the linked server before applying changes.".into());
        }
        let outcome = match tokio::time::timeout(
            BATCH_TIMEOUT,
            client.execute_linked_server_batch(&sql, &batch.parameters, batch.operations),
        )
        .await
        {
            Ok(result) => result.into(),
            Err(_) => SqlServerLinkedServerOutcome::Unknown,
        };
        Ok(outcome)
    }
    .await;
    state.detach_pool_by_key(&key, false).await;
    result
}

struct LinkedBatch<'a> {
    statements: String,
    parameters: Vec<&'a str>,
    operations: usize,
    preview: bool,
}

impl<'a> LinkedBatch<'a> {
    fn secret(&mut self, value: &'a str, max_units: usize) -> Result<String, String> {
        validate_value(value, max_units)?;
        if self.preview {
            return Ok(format!("N'{MASK}'"));
        }
        // sp_executesql also takes @stmt and @params out of the 2,100 RPC arguments.
        if self.parameters.len() >= 2_098 {
            return Err("Too many bound values in the linked server request.".into());
        }
        self.parameters.push(value);
        Ok(format!("@P{}", self.parameters.len()))
    }

    fn procedure(&mut self, call: std::fmt::Arguments<'_>) {
        self.operations += 1;
        if self.preview {
            writeln!(self.statements, "EXEC master.dbo.{call};").unwrap();
        } else {
            writeln!(self.statements, "EXEC @dbx_rc = master.dbo.{call};").unwrap();
            self.statements.push_str("IF @dbx_rc <> 0 RAISERROR(N'Linked server procedure failed (return code %d).', 16, 1, @dbx_rc);\nSET @dbx_completed = @dbx_completed + 1;\n");
        }
    }
}

fn build_statements(request: &SqlServerLinkedServerRequest, preview: bool) -> Result<LinkedBatch<'_>, String> {
    let mut batch = LinkedBatch { statements: String::new(), parameters: Vec::new(), operations: 0, preview };
    if let SqlServerLinkedServerRequest::Create { options, .. }
    | SqlServerLinkedServerRequest::SaveOptions { options, .. } = request
    {
        if options.iter().any(|option| matches!(option.name, LinkedServerOption::RemoteProcTransactionPromotion)) {
            writeln!(batch.statements, "IF NOT {PROMOTION_COLUMN_EXISTS} BEGIN RAISERROR(N'Remote procedure transaction promotion is unavailable on this instance.', 16, 1); RETURN; END;").unwrap();
        }
    }
    match request {
        SqlServerLinkedServerRequest::Create {
            name,
            product,
            provider,
            data_source,
            location,
            provider_string,
            catalog,
            logins,
            options,
        } => {
            let server = name_literal(name).map_err(|_| "Invalid linked server name.".to_string())?;
            writeln!(batch.statements, "IF EXISTS (SELECT 1 FROM master.dbo.sysservers WHERE srvname = {server}) RAISERROR(N'The linked server already exists.', 16, 1);").unwrap();
            let mut params = vec![format!("@server = {server}")];
            if let Some(provider) = provider {
                let product = product.as_deref().unwrap_or("");
                if product.to_ascii_lowercase().contains("sql server") {
                    return Err(
                        "With an explicit provider, leave the product blank or use a name without 'SQL Server'.".into(),
                    );
                }
                params.push(format!("@srvproduct = {}", literal(product, 128)?));
                params.push(format!("@provider = {}", literal(provider, 128)?));
            } else {
                if data_source.is_some() || location.is_some() || provider_string.is_some() || catalog.is_some() {
                    return Err(
                        "Choose a provider to specify a data source, location, provider string, or catalog.".into()
                    );
                }
                if let Some(product) = product {
                    if !product.trim_end_matches(' ').eq_ignore_ascii_case("SQL Server") {
                        return Err("Choose a provider to specify a product other than 'SQL Server'.".into());
                    }
                    params.push(format!("@srvproduct = {}", literal(product, 128)?));
                }
            }
            if let Some(data_source) = data_source {
                params.push(format!("@datasrc = {}", literal(data_source, 4_000)?));
            }
            if let Some(location) = location {
                params.push(format!("@location = {}", literal(location, 4_000)?));
            }
            if let Some(provider_string) = provider_string {
                params.push(format!("@provstr = {}", batch.secret(provider_string, 4_000)?));
            }
            if let Some(catalog) = catalog {
                params.push(format!("@catalog = {}", literal(catalog, 128)?));
            }
            batch.procedure(format_args!("sp_addlinkedserver {}", params.join(", ")));
            append_logins(&mut batch, &server, logins)?;
            append_options(&mut batch, &server, options)?;
        }
        SqlServerLinkedServerRequest::SaveLogins { name, logins } => {
            let server = name_literal(name).map_err(|_| "Invalid linked server name.".to_string())?;
            require_existing_server(&mut batch.statements, &server);
            append_logins(&mut batch, &server, logins)?;
        }
        SqlServerLinkedServerRequest::SaveOptions { name, options } => {
            let server = name_literal(name).map_err(|_| "Invalid linked server name.".to_string())?;
            require_existing_server(&mut batch.statements, &server);
            append_options(&mut batch, &server, options)?;
        }
        SqlServerLinkedServerRequest::Drop { name } => {
            let server = name_literal(name).map_err(|_| "Invalid linked server name.".to_string())?;
            require_existing_server(&mut batch.statements, &server);
            batch.procedure(format_args!("sp_dropserver @server = {server}, @droplogins = N'droplogins'"));
        }
    }
    Ok(batch)
}

fn require_existing_server(sql: &mut String, server: &str) {
    writeln!(sql, "IF NOT EXISTS (SELECT 1 FROM master.dbo.sysservers WHERE srvname = {server} AND srvid <> 0 AND isremote = 0) RAISERROR(N'The linked server is absent or not visible.', 16, 1);").unwrap();
}

fn append_logins<'a>(batch: &mut LinkedBatch<'a>, server: &str, logins: &'a [LoginMapping]) -> Result<(), String> {
    for login in logins {
        let local = match login.local_login.as_deref().map(str::trim) {
            Some("") => return Err("A per-login mapping requires a local login name.".into()),
            Some(name) => control_free_literal(name, 128)?,
            None => "NULL".to_string(),
        };
        if login.without_security_context
            && (login.uses_self || login.remove || login.remote_user.is_some() || login.remote_password.is_some())
        {
            return Err(
                "A mapping without a security context cannot include credentials, impersonation or removal.".into()
            );
        }
        if login.remove {
            batch.procedure(format_args!("sp_droplinkedsrvlogin @rmtsrvname = {server}, @locallogin = {local}"));
            continue;
        }
        let mut params = vec![format!("@rmtsrvname = {server}"), format!("@locallogin = {local}")];
        if login.without_security_context {
            params.push("@useself = N'FALSE', @rmtuser = NULL, @rmtpassword = NULL".to_owned());
        } else if login.uses_self {
            params.push("@useself = N'TRUE'".to_owned());
        } else {
            let user = login
                .remote_user
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .ok_or("A remote user is required when the current security context is not used.")?;
            let password = login
                .remote_password
                .as_deref()
                .filter(|value| !value.is_empty())
                .ok_or("A remote password is required when the current security context is not used.")?;
            params.push("@useself = N'FALSE'".to_string());
            params.push(format!("@rmtuser = {}", literal(user, 128)?));
            params.push(format!("@rmtpassword = {}", batch.secret(password, 128)?));
        }
        batch.procedure(format_args!("sp_addlinkedsrvlogin {}", params.join(", ")));
    }
    Ok(())
}

fn append_options(batch: &mut LinkedBatch<'_>, server: &str, options: &[OptionChange]) -> Result<(), String> {
    for option in options {
        let (name, value) = match option.name {
            LinkedServerOption::DataAccess => ("data access", boolean(&option.value)?),
            LinkedServerOption::Rpc => ("rpc", boolean(&option.value)?),
            LinkedServerOption::RpcOut => ("rpc out", boolean(&option.value)?),
            LinkedServerOption::RemoteProcTransactionPromotion => {
                ("remote proc transaction promotion", boolean(&option.value)?)
            }
            LinkedServerOption::UseRemoteCollation => ("use remote collation", boolean(&option.value)?),
            LinkedServerOption::CollationCompatible => ("collation compatible", boolean(&option.value)?),
            LinkedServerOption::CollationName => ("collation name", literal(option.value.trim(), 128)?),
            LinkedServerOption::ConnectTimeout => ("connect timeout", timeout(&option.value)?),
            LinkedServerOption::QueryTimeout => ("query timeout", timeout(&option.value)?),
        };
        batch.procedure(format_args!("sp_serveroption @server = {server}, @optname = N'{name}', @optvalue = {value}"));
    }
    Ok(())
}

fn boolean(value: &str) -> Result<String, String> {
    match value.trim().to_ascii_lowercase().as_str() {
        "true" => Ok("N'true'".to_string()),
        "false" => Ok("N'false'".to_string()),
        _ => Err("A linked server option must be true or false.".to_string()),
    }
}

fn timeout(value: &str) -> Result<String, String> {
    let seconds: i64 =
        value.trim().parse().map_err(|_| "A linked server timeout must be a whole number of seconds.".to_string())?;
    if !(0..=2_147_483_647).contains(&seconds) {
        return Err("A linked server timeout must be between 0 and 2147483647 seconds.".to_string());
    }
    Ok(format!("N'{seconds}'"))
}

// sp_addlinkedserver cannot run in a user transaction; catch inside the batch to retain the confirmed prefix.
fn wrap(batch: &LinkedBatch<'_>) -> Result<String, String> {
    if batch.statements.encode_utf16().count() > 1_000_000 {
        return Err("The generated linked server batch is too large.".into());
    }
    let message = if batch.parameters.is_empty() {
        "CAST(ERROR_MESSAGE() AS nvarchar(2048))"
    } else {
        "CAST(NULL AS nvarchar(2048))"
    };
    let inner = format!(
        "DECLARE @dbx_rc int, @dbx_completed int;\nSET @dbx_completed = 0;\nBEGIN TRY\n{}END TRY\n\
         BEGIN CATCH\nSELECT ERROR_NUMBER() AS dbx_security_result, {message} AS dbx_security_message, @dbx_completed AS dbx_linked_completed;\nRETURN;\nEND CATCH;\n\
         SELECT 0 AS dbx_security_result, CAST(NULL AS nvarchar(2048)) AS dbx_security_message, @dbx_completed AS dbx_linked_completed;",
        batch.statements,
    );
    let mut call = format!("EXEC sys.sp_executesql N'{}'", inner.replace('\'', "''"));
    if !batch.parameters.is_empty() {
        let mut declarations = Vec::with_capacity(batch.parameters.len());
        let mut assignments = Vec::with_capacity(batch.parameters.len());
        for i in 1..=batch.parameters.len() {
            declarations.push(format!("@P{i} nvarchar(4000)"));
            assignments.push(format!("@P{i} = @P{i}"));
        }
        write!(call, ", N'{}', {}", declarations.join(", "), assignments.join(", ")).unwrap();
    }
    Ok(format!(
        "IF @@TRANCOUNT <> 0 BEGIN SELECT 51020 AS dbx_security_result, CAST(NULL AS nvarchar(2048)) AS dbx_security_message, 0 AS dbx_linked_completed; RETURN; END;\n\
         SET IMPLICIT_TRANSACTIONS OFF;\nSET XACT_ABORT ON;\nSET NOCOUNT ON;\nUSE [master];\n\
         IF ISNULL(DB_ID(), 0) <> 1 BEGIN SELECT 51027 AS dbx_security_result, CAST(NULL AS nvarchar(2048)) AS dbx_security_message, 0 AS dbx_linked_completed; RETURN; END;\n\
         BEGIN TRY\n{call};\nEND TRY\nBEGIN CATCH\n\
         SELECT ERROR_NUMBER() AS dbx_security_result, {message} AS dbx_security_message, CAST(NULL AS int) AS dbx_linked_completed;\nEND CATCH;"
    ))
}

impl From<SqlServerLinkedWriteResult> for SqlServerLinkedServerOutcome {
    fn from(result: SqlServerLinkedWriteResult) -> Self {
        match result {
            SqlServerLinkedWriteResult::Applied => Self::Applied,
            SqlServerLinkedWriteResult::EncryptionRequired => Self::EncryptionRequired,
            SqlServerLinkedWriteResult::Unknown => Self::Unknown,
            SqlServerLinkedWriteResult::ServerError { code, message, completed_operations } => {
                Self::ServerError { code, message, completed_operations }
            }
        }
    }
}

fn map_connection_failure(outcome: SqlServerSecurityOutcome) -> SqlServerLinkedServerOutcome {
    match outcome {
        SqlServerSecurityOutcome::Rejected { reason } => SqlServerLinkedServerOutcome::Rejected { reason },
        SqlServerSecurityOutcome::ServerError { code } => SqlServerLinkedServerOutcome::Rejected {
            reason: format!("SQL Server rejected the connection to master (error {code})."),
        },
        SqlServerSecurityOutcome::EncryptionRequired => SqlServerLinkedServerOutcome::EncryptionRequired,
        SqlServerSecurityOutcome::Applied | SqlServerSecurityOutcome::Unknown => SqlServerLinkedServerOutcome::Unknown,
    }
}

async fn run(state: &AppState, connection_id: &str, sql: &str, limit: usize) -> Result<Vec<db::QueryResult>, String> {
    let pool =
        state.pool_handle(connection_id).await.ok_or_else(|| "The SQL Server connection is not open.".to_string())?;
    match pool {
        PoolKind::SqlServer(client) => {
            let mut client = client.lock().await;
            tokio::time::timeout(
                BATCH_TIMEOUT,
                db::sqlserver::execute_simple_batch_with_max_rows(&mut client, sql, Some(limit)),
            )
            .await
            .map_err(|_| "The linked server request timed out.".to_string())?
        }
        PoolKind::Agent(client) => {
            let config = state.configs.read().await.get(connection_id).cloned();
            let mut client = client.lock().await;
            let params = agent_execute_query_params(
                sql,
                Some("master"),
                None,
                QueryExecutionOptions { max_rows: Some(limit), ..Default::default() },
            );
            let result = tokio::time::timeout(
                BATCH_TIMEOUT,
                client.execute_query_with_timeout::<db::QueryResult>(params, agent_metadata_timeout(config.as_ref())),
            )
            .await
            .map_err(|_| "The linked server request timed out.".to_string())?
            .map_err(|error| error.to_string())?;
            Ok(vec![result])
        }
        _ => Err("Linked server administration requires a SQL Server connection.".to_string()),
    }
}

fn name_literal(server: &str) -> Result<String, ()> {
    let server = server.trim();
    if server.is_empty() || server.chars().any(char::is_control) || server.encode_utf16().count() > 128 {
        return Err(());
    }
    Ok(format!("N'{}'", server.replace('\'', "''")))
}

fn validate_value(value: &str, max_units: usize) -> Result<(), String> {
    if value.contains('\0') || value.encode_utf16().count() > max_units {
        return Err("Invalid value for the linked server definition.".into());
    }
    Ok(())
}

fn literal(value: &str, max_units: usize) -> Result<String, String> {
    validate_value(value, max_units)?;
    Ok(format!("N'{}'", value.replace('\'', "''")))
}

/// Login names stay printable; provider strings, remote users and passwords may not.
fn control_free_literal(value: &str, max_units: usize) -> Result<String, String> {
    if value.chars().any(char::is_control) {
        return Err("Invalid name for the linked server definition.".to_string());
    }
    literal(value, max_units)
}

fn failure_status(error: &str) -> SqlServerLinkedServerStatus {
    let lower = error.to_ascii_lowercase();
    if lower.contains("permission was denied") || lower.contains("execute permission") {
        SqlServerLinkedServerStatus::Denied
    } else if lower.contains("invalid object name") || lower.contains("could not find stored procedure") {
        SqlServerLinkedServerStatus::Unsupported
    } else {
        SqlServerLinkedServerStatus::Error
    }
}

fn complete_catalog<'a>(results: &'a [db::QueryResult], columns: &[&str]) -> Option<&'a db::QueryResult> {
    let mut sets = results.iter().filter(|set| !set.columns.is_empty());
    let set = sets.next()?;
    if sets.next().is_some()
        || set.truncated
        || set.has_more
        || set.columns.len() != columns.len()
        || !has_columns(set, columns)
        || set.rows.iter().any(|row| row.len() != columns.len())
    {
        return None;
    }
    Some(set)
}

fn linked_server_row<'a>(results: &'a [db::QueryResult], server: &str) -> Option<Row<'a>> {
    let flags = [
        "is_data_access_enabled",
        "is_remote_login_enabled",
        "is_rpc_out_enabled",
        "is_collation_compatible",
        "uses_remote_collation",
    ];
    let set = complete_catalog(
        results,
        &[
            "name",
            "product",
            "provider",
            "data_source",
            "location",
            "provider_string",
            "catalog",
            "is_data_access_enabled",
            "is_remote_login_enabled",
            "is_rpc_out_enabled",
            "is_collation_compatible",
            "uses_remote_collation",
            "collation_name",
            "connect_timeout",
            "query_timeout",
            "modify_date",
        ],
    )?;
    let [cells] = set.rows.as_slice() else { return None };
    let row = Row { columns: &set.columns, cells };
    if row.cell("name")?.as_str()? != server || !flags.iter().all(|flag| matches!(row.int(flag), Some(0 | 1))) {
        return None;
    }
    Some(row)
}

fn decode_login_catalog(results: &[db::QueryResult]) -> Option<Vec<SqlServerLinkedServerLogin>> {
    let set = complete_catalog(results, &["local_principal_id", "uses_self_credential", "remote_name", "local_login"])?;
    let mut seen = std::collections::HashSet::new();
    set.rows
        .iter()
        .map(|cells| {
            let row = Row { columns: &set.columns, cells };
            let id = row.int("local_principal_id")?;
            let uses_self = row.int("uses_self_credential")?;
            if id < 0 || !seen.insert(id) || !matches!(uses_self, 0 | 1) {
                return None;
            }
            let local_login = if id == 0 {
                None
            } else {
                Some(row.cell("local_login").and_then(Value::as_str).filter(|name| !name.is_empty())?.to_owned())
            };
            Some(SqlServerLinkedServerLogin {
                local_login,
                uses_self_credential: uses_self != 0,
                remote_name: row.text("remote_name"),
            })
        })
        .collect()
}

fn has_columns(result: &db::QueryResult, columns: &[&str]) -> bool {
    columns.iter().all(|column| result.columns.iter().any(|name| name.eq_ignore_ascii_case(column)))
}

struct Row<'a> {
    columns: &'a [String],
    cells: &'a [Value],
}

impl Row<'_> {
    fn cell(&self, name: &str) -> Option<&Value> {
        let index = self.columns.iter().position(|column| column.eq_ignore_ascii_case(name))?;
        self.cells.get(index).filter(|value| !value.is_null())
    }

    fn text(&self, name: &str) -> Option<String> {
        self.cell(name).map(|value| match value {
            Value::String(text) => text.clone(),
            other => other.to_string(),
        })
    }

    fn int(&self, name: &str) -> Option<i64> {
        match self.cell(name)? {
            Value::Number(number) => number.as_i64(),
            Value::Bool(flag) => Some(i64::from(*flag)),
            Value::String(text) => text.trim().parse().ok(),
            _ => None,
        }
    }

    fn flag(&self, name: &str) -> bool {
        self.int(name).is_some_and(|value| value != 0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn result(columns: &[&str], rows: Vec<Vec<Value>>) -> db::QueryResult {
        serde_json::from_value(json!({
            "columns": columns,
            "rows": rows,
            "affected_rows": 0,
            "execution_time_ms": 0,
        }))
        .expect("query result")
    }

    fn request(value: Value) -> Result<SqlServerLinkedServerRequest, String> {
        serde_json::from_value(value).map_err(|_| "Invalid request.".to_string())
    }

    fn ordered(sql: &str, fragments: &[&str]) {
        let mut rest = sql;
        for fragment in fragments {
            rest = rest.split_once(fragment).expect(fragment).1;
        }
    }

    fn assert_bound_values(batch: &LinkedBatch<'_>, expected: &[&str]) {
        assert!(batch.parameters.as_slice() == expected, "RPC parameter values or order differ");
    }

    #[test]
    fn names_are_validated_and_quoted_before_they_reach_sql() {
        assert_eq!(name_literal(" ERP] link ").unwrap(), "N'ERP] link'");
        assert_eq!(name_literal("o'brien").unwrap(), "N'o''brien'");
        for invalid in ["", "   ", "line\nbreak", &"x".repeat(129)] {
            assert!(name_literal(invalid).is_err());
        }
    }

    #[test]
    fn details_project_only_null_or_the_fixed_provider_string_mask() {
        assert!(DETAILS_SQL
            .contains("CASE WHEN s.provider_string IS NULL THEN NULL ELSE N'********' END AS provider_string"));
        assert_eq!(DETAILS_SQL.matches("provider_string").count(), 2);
    }

    #[test]
    fn details_project_and_decode_inbound_and_outbound_rpc_independently() {
        assert!(DETAILS_SQL.contains("s.is_remote_login_enabled"));
        assert!(DETAILS_SQL.contains("s.is_rpc_out_enabled"));
        assert!(!DETAILS_SQL.contains("s.is_rpc_enabled"));
        for (inbound, outbound) in [(true, false), (false, true)] {
            let response =
                result(&["is_rpc_out_enabled", "is_remote_login_enabled"], vec![vec![json!(outbound), json!(inbound)]]);
            let row = Row { columns: &response.columns, cells: &response.rows[0] };
            let options = decode_server_options(&row);
            assert_eq!((options.rpc, options.remote_login, options.rpc_out), (inbound, inbound, outbound));
        }
    }

    #[test]
    fn readback_accepts_only_the_requested_visible_link() {
        let columns = [
            "name",
            "product",
            "provider",
            "data_source",
            "location",
            "provider_string",
            "catalog",
            "is_data_access_enabled",
            "is_remote_login_enabled",
            "is_rpc_out_enabled",
            "is_collation_compatible",
            "uses_remote_collation",
            "collation_name",
            "connect_timeout",
            "query_timeout",
            "modify_date",
        ];
        let mut cells = vec![Value::Null; columns.len()];
        cells[0] = json!("selected");
        cells[7..12].fill(json!(false));
        let rows = [result(&columns, vec![cells.clone()])];
        assert!(linked_server_row(&rows, "selected").is_some());
        assert!(linked_server_row(&rows, "other").is_none());
        assert!(linked_server_row(&[result(&columns, vec![])], "selected").is_none());
        cells[8] = Value::Null;
        assert!(linked_server_row(&[result(&columns, vec![cells])], "selected").is_none());
        assert!(DETAILS_SQL.contains("s.name = {name} AND s.is_linked = 1"));
        assert!(LOGINS_SQL.contains("s.name = {name} AND s.is_linked = 1"));
    }

    #[test]
    fn blank_named_mappings_never_expand_to_all_logins() {
        for name in ["", "  "] {
            for mode in [
                json!({"usesSelf":true}),
                json!({"remove":true}),
                json!({"usesSelf":false,"remoteUser":"fixture","remotePassword":"value"}),
            ] {
                let mut login = mode;
                login["localLogin"] = json!(name);
                let req = request(
                    json!({"kind":"create","name":"Fixture","logins":[{"localLogin":null,"remove":true},login]}),
                )
                .unwrap();
                assert!(build_statements(&req, false).is_err());
                assert!(sqlserver_linked_server_script(&req).is_err());
            }
        }
    }

    #[test]
    fn promotion_readback_is_optional_and_tied_to_one_link() {
        assert!(!DETAILS_SQL.contains("is_remote_proc_transaction_promotion_enabled"));
        assert!(PROMOTION_COLUMN_EXISTS.contains("OBJECT_ID(N'sys.servers')"));
        for (value, expected) in
            [(json!(0), Some(false)), (json!(true), Some(true)), (Value::Null, None), (json!(2), None)]
        {
            let rows = [result(&["promotion", "name"], vec![vec![value, json!("fixture")]])];
            assert_eq!(decode_promotion(&rows, "fixture"), expected);
            assert_eq!(decode_promotion(&rows, "other"), None);
        }
        assert_eq!(decode_promotion(&[], "fixture"), None);
    }

    #[test]
    fn an_explicit_promotion_change_checks_support_before_any_mutation() {
        for value in ["true", "false"] {
            let setting = json!({"name":"remoteProcTransactionPromotion", "value":value});
            let create = request(json!({"kind":"create", "name":"fixture", "options":[setting.clone()]})).unwrap();
            let batch = build_statements(&create, false).unwrap();
            ordered(
                &batch.statements,
                &[
                    "IF NOT EXISTS (SELECT 1 FROM sys.all_columns",
                    "RETURN; END;",
                    "sp_addlinkedserver",
                    "sp_serveroption",
                    "@optname = N'remote proc transaction promotion'",
                    &format!("@optvalue = N'{value}'"),
                ],
            );
            assert_eq!(batch.operations, 2);
            let update = request(json!({"kind":"saveOptions", "name":"fixture", "options":[setting]})).unwrap();
            let update = build_statements(&update, false).unwrap();
            ordered(&update.statements, &["IF NOT EXISTS (SELECT 1 FROM sys.all_columns", "sp_serveroption"]);
            assert_eq!(update.operations, 1);
            assert!(update.parameters.is_empty());
        }
        let inherit = request(json!({"kind":"create", "name":"fixture"})).unwrap();
        let inherit = build_statements(&inherit, false).unwrap();
        assert!(
            !inherit.statements.contains("transaction promotion") && !inherit.statements.contains("sys.all_columns")
        );
    }

    #[test]
    fn only_explicit_no_context_maps_both_remote_credentials_to_null() {
        let make = |mapping| request(json!({"kind":"saveLogins","name":"Fixture","logins":[mapping]})).unwrap();
        let mapping = json!({"localLogin":null,"usesSelf":false,"withoutSecurityContext":true});
        let req = make(mapping.clone());
        let batch = build_statements(&req, false).unwrap();
        assert!(batch.parameters.is_empty());
        assert_eq!(batch.operations, 1);
        assert!(batch
            .statements
            .contains("@locallogin = NULL, @useself = N'FALSE', @rmtuser = NULL, @rmtpassword = NULL;"));
        assert!(!batch.statements.contains("sp_droplinkedsrvlogin"));
        for (key, value) in [
            ("usesSelf", json!(true)),
            ("remove", json!(true)),
            ("remoteUser", json!("somebody")),
            ("remotePassword", json!("value")),
            ("withoutSecurityContext", json!(false)),
        ] {
            let mut invalid = mapping.clone();
            invalid[key] = value;
            assert!(build_statements(&make(invalid), false).is_err());
        }
    }

    #[test]
    fn option_rows_decode_by_column_name() {
        let response = result(
            &["name", "provider", "is_rpc_out_enabled", "connect_timeout", "provider_string"],
            vec![vec![json!("ERP"), json!("MSOLEDBSQL"), json!(0), json!(15), json!("********")]],
        );
        let row = Row { columns: &response.columns, cells: &response.rows[0] };
        let options = decode_server_options(&row);
        assert!(!options.rpc_out);
        assert_eq!(options.connect_timeout, Some(15));
        assert_eq!(row.text("provider_string").as_deref(), Some("********"));
    }

    #[test]
    fn login_catalog_decodes_global_and_named_mappings_by_column_name() {
        let response = result(
            &["remote_name", "local_login", "uses_self_credential", "local_principal_id"],
            vec![
                vec![json!(null), json!(null), json!(1), json!(0)],
                vec![json!("app_remote"), json!("app_local"), json!(0), json!(5)],
            ],
        );
        let logins = decode_login_catalog(&[response]).expect("complete login catalog");
        assert_eq!(logins.len(), 2);
        assert!(logins[0].local_login.is_none() && logins[0].remote_name.is_none());
        assert!(logins[0].uses_self_credential);
        assert_eq!(logins[1].local_login.as_deref(), Some("app_local"));
        assert_eq!(logins[1].remote_name.as_deref(), Some("app_remote"));
        assert!(!logins[1].uses_self_credential);
    }

    #[test]
    fn login_catalog_requires_one_complete_result_even_when_empty() {
        let columns = ["local_principal_id", "uses_self_credential", "remote_name", "local_login"];
        let empty = || result(&columns, vec![]);
        assert!(decode_login_catalog(&[empty()]).expect("complete empty catalog").is_empty());
        assert!(decode_login_catalog(&[]).is_none());
        assert!(decode_login_catalog(&[empty(), empty()]).is_none());
        assert!(decode_login_catalog(&[empty(), result(&["other"], vec![])]).is_none());
        let mut duplicate_columns = columns.to_vec();
        duplicate_columns.push("local_login");
        assert!(decode_login_catalog(&[result(&duplicate_columns, vec![])]).is_none());
        for (truncated, has_more) in [(true, false), (false, true)] {
            let mut page = empty();
            page.truncated = truncated;
            page.has_more = has_more;
            assert!(decode_login_catalog(&[page]).is_none());
        }
        for missing in columns {
            let partial: Vec<_> = columns.into_iter().filter(|column| *column != missing).collect();
            assert!(decode_login_catalog(&[result(&partial, vec![])]).is_none(), "missing {missing}");
        }
    }

    #[test]
    fn an_incomplete_or_unidentified_login_invalidates_the_whole_catalog() {
        let columns = ["local_principal_id", "uses_self_credential", "remote_name", "local_login"];
        let visible = vec![json!(3), json!(1), json!(null), json!("app_local")];
        for invalid in [
            vec![json!(0), json!(1), json!(null)],
            vec![json!(null), json!(1), json!(null), json!(null)],
            vec![json!(5), json!(0), json!("app_remote"), json!(null)],
        ] {
            let response = result(&columns, vec![visible.clone(), invalid]);
            assert!(decode_login_catalog(&[response]).is_none());
        }
    }

    #[test]
    fn provider_lists_are_decoded_from_the_undocumented_column_names() {
        let columns = ["Parse Name", "Provider Name", "Provider Description"];
        let row = vec![json!("MSOLEDBSQL.1"), json!(" MSOLEDBSQL "), json!(null)];
        let decoded = decode_providers(&[result(&columns, vec![row.clone()])]).unwrap();
        assert_eq!(decoded.len(), 1);
        assert_eq!(decoded[0].name, "MSOLEDBSQL");
        assert_eq!(decoded[0].parse_name.as_deref(), Some("MSOLEDBSQL.1"));
        assert!(decoded[0].description.is_none());
        assert!(decode_providers(&[result(&columns, vec![])]).unwrap().is_empty());
        assert!(decode_providers(&[result(&["Error"], vec![])]).is_none());
        assert!(decode_providers(&[result(&columns, vec![vec![json!(null), json!(" "), json!(null)]])]).is_none());
        let mut partial = result(&columns, vec![row]);
        partial.truncated = true;
        assert!(decode_providers(&[partial]).is_none());
    }

    #[test]
    fn failures_map_to_the_state_the_ui_must_show() {
        assert_eq!(
            failure_status("The EXECUTE permission was denied on the object 'sp_testlinkedserver'."),
            SqlServerLinkedServerStatus::Denied
        );
        assert_eq!(failure_status("Invalid object name 'sys.servers'."), SqlServerLinkedServerStatus::Unsupported);
        assert_eq!(
            failure_status("Access to the remote server is denied because no login-mapping exists."),
            SqlServerLinkedServerStatus::Error
        );
    }

    #[test]
    fn reads_never_carry_a_mutating_statement() {
        for sql in [DETAILS_SQL, LOGINS_SQL, PROVIDERS_SQL, TEST_SQL] {
            let upper = sql.to_ascii_uppercase();
            for forbidden in
                ["DROP ", "ALTER ", "UPDATE ", "INSERT ", "DELETE ", "SP_ADDLINKED", "SP_DROPLINKED", "SP_SERVEROPTION"]
            {
                assert!(!upper.contains(forbidden), "{forbidden} in {sql}");
            }
        }
    }

    fn create_with_logins_and_options() -> SqlServerLinkedServerRequest {
        request(json!({
            "kind": "create", "name": "ERP] link",
            "provider": "MSOLEDBSQL", "dataSource": "erp\\instance", "catalog": "db]α",
            "logins": [
                {"localLogin": null, "remove": true},
                {"localLogin": "app]login", "usesSelf": false, "remoteUser": "remote]'user", "remotePassword": "fixture-create-value"}
            ],
            "options": [{"name": "rpcOut", "value": "TRUE"}, {"name": "queryTimeout", "value": "600"}]
        }))
        .unwrap()
    }

    #[test]
    fn create_runs_outside_a_transaction_and_orders_server_logins_then_options() {
        let request = create_with_logins_and_options();
        let batch = build_statements(&request, false).unwrap();
        assert_bound_values(&batch, &["fixture-create-value"]);
        ordered(
            &batch.statements,
            &[
                "IF EXISTS (SELECT 1 FROM master.dbo.sysservers WHERE srvname = N'ERP] link')",
                "EXEC @dbx_rc = master.dbo.sp_addlinkedserver @server = N'ERP] link'",
                "@srvproduct = N''",
                "@provider = N'MSOLEDBSQL'",
                "@datasrc = N'erp\\instance'",
                "@catalog = N'db]α'",
                "EXEC @dbx_rc = master.dbo.sp_droplinkedsrvlogin @rmtsrvname = N'ERP] link', @locallogin = NULL;",
                "EXEC @dbx_rc = master.dbo.sp_addlinkedsrvlogin @rmtsrvname = N'ERP] link', @locallogin = N'app]login'",
                "@useself = N'FALSE'",
                "@rmtuser = N'remote]''user'",
                "@rmtpassword = @P1;",
                "EXEC @dbx_rc = master.dbo.sp_serveroption @server = N'ERP] link', @optname = N'rpc out', @optvalue = N'true';",
                "@optname = N'query timeout', @optvalue = N'600';",
            ],
        );

        let sql = wrap(&batch).unwrap();
        ordered(
            &sql,
            &[
                "IF @@TRANCOUNT <> 0",
                "RETURN;",
                "SET IMPLICIT_TRANSACTIONS OFF",
                "USE [master]",
                "BEGIN TRY",
                "EXEC sys.sp_executesql N'",
                "END TRY",
                "BEGIN CATCH",
                "SELECT ERROR_NUMBER() AS dbx_security_result",
            ],
        );
        let upper = sql.to_ascii_uppercase();
        assert!(!upper.contains("BEGIN TRAN"));
        assert!(!upper.contains("COMMIT"));
    }

    #[test]
    fn failed_procedures_report_only_previously_confirmed_operations() {
        let request = create_with_logins_and_options();
        let sql = wrap(&build_statements(&request, false).unwrap()).unwrap();
        let calls = [
            "EXEC @dbx_rc = master.dbo.sp_addlinkedserver ",
            "EXEC @dbx_rc = master.dbo.sp_droplinkedsrvlogin ",
            "EXEC @dbx_rc = master.dbo.sp_addlinkedsrvlogin ",
            "EXEC @dbx_rc = master.dbo.sp_serveroption ",
            "EXEC @dbx_rc = master.dbo.sp_serveroption ",
        ];
        let mut fragments = vec!["BEGIN TRY", "EXEC sys.sp_executesql N'", "SET @dbx_completed = 0;", "BEGIN TRY"];
        for call in calls {
            fragments.extend([
                call,
                "IF @dbx_rc <> 0 RAISERROR(",
                ", 16, 1, @dbx_rc);",
                "SET @dbx_completed = @dbx_completed + 1;",
            ]);
        }
        fragments.extend([
            "END TRY",
            "BEGIN CATCH",
            "SELECT ERROR_NUMBER() AS dbx_security_result",
            "@dbx_completed AS dbx_linked_completed;",
            "RETURN;",
            "END CATCH;",
            "SELECT 0 AS dbx_security_result",
            "@dbx_completed AS dbx_linked_completed;",
            "END TRY",
            "BEGIN CATCH",
            "SELECT ERROR_NUMBER() AS dbx_security_result",
            "CAST(NULL AS int) AS dbx_linked_completed;",
            "END CATCH;",
        ]);
        ordered(&sql, &fragments);
        assert_eq!(sql.matches("SET @dbx_completed = ").count(), 1 + calls.len());
    }

    #[test]
    fn the_batch_calls_each_requested_operation_once() {
        let request = create_with_logins_and_options();
        let sql = wrap(&build_statements(&request, false).unwrap()).unwrap();
        for (fragment, count) in [
            ("EXEC sys.sp_executesql ", 1),
            ("sp_addlinkedserver ", 1),
            ("sp_droplinkedsrvlogin ", 1),
            ("sp_addlinkedsrvlogin ", 1),
            ("sp_serveroption ", 2),
            ("@optname = N''rpc out''", 1),
            ("@optname = N''query timeout''", 1),
        ] {
            assert_eq!(sql.matches(fragment).count(), count, "{fragment}");
        }
    }

    #[test]
    fn provider_properties_require_an_explicit_provider_even_when_the_value_is_empty() {
        for field in ["dataSource", "location", "providerString", "catalog"] {
            for value in ["", "fixture-private-value"] {
                let mut input = json!({"kind":"create", "name":"Fixture"});
                input[field] = json!(value);
                let req = request(input).unwrap();
                for preview in [false, true] {
                    let error = build_statements(&req, preview).err().expect("provider required");
                    assert!(error.contains("provider") && error.contains("provider string"));
                    assert!(!error.contains("fixture-private-value"));
                }
            }
        }
    }

    #[test]
    fn reserved_and_custom_products_require_the_matching_provider_mode() {
        for (provider, product) in [
            (Some("MSOLEDBSQL"), "SQL Server"),
            (Some("MSOLEDBSQL"), "Vendor sQl SeRvEr Edition"),
            (None, "Vendor"),
            (None, ""),
            (None, " SQL Server"),
            (Some(""), "SQL Server"),
        ] {
            let req =
                request(json!({"kind":"create", "name":"Fixture", "product":product, "provider":provider})).unwrap();
            for preview in [false, true] {
                let error = build_statements(&req, preview).err().expect("incompatible product and provider");
                assert!(error.contains("provider") && !error.contains("Vendor"));
            }
        }
    }

    #[test]
    fn shortcut_and_user_defined_products_generate_supported_calls() {
        for (provider, product, args) in [
            (None, None, ""),
            (None, Some("sQl SeRvEr "), ", @srvproduct = N'sQl SeRvEr '"),
            (Some(""), None, ", @srvproduct = N'', @provider = N''"),
            (Some("MSOLEDBSQL"), None, ", @srvproduct = N'', @provider = N'MSOLEDBSQL'"),
            (
                Some("FixtureProvider"),
                Some("Vendor's SQLServer"),
                ", @srvproduct = N'Vendor''s SQLServer', @provider = N'FixtureProvider'",
            ),
        ] {
            let req =
                request(json!({"kind":"create", "name":"Fixture", "product":product, "provider":provider})).unwrap();
            for preview in [false, true] {
                let batch = build_statements(&req, preview).unwrap();
                assert!(batch.statements.contains(&format!("sp_addlinkedserver @server = N'Fixture'{args};")));
            }
        }
    }

    #[test]
    fn credentials_are_never_part_of_the_statement_text() {
        let provider = "OpaqueSetting={sample;private};VendorKey=sample-extra";
        let password = "sample-密'\u{20000};@P2";
        let second = "second-fixture-value";
        let saved = request(json!({
            "kind":"create", "name":"Fixture", "provider":"MSOLEDBSQL", "providerString":provider,
            "logins":[{"usesSelf":false,"remoteUser":"reporter","remotePassword":password},
                      {"localLogin":"reader","usesSelf":false,"remoteUser":"reader","remotePassword":second}]
        }))
        .unwrap();
        let batch = build_statements(&saved, false).unwrap();
        let sql = wrap(&batch).unwrap();
        let preview = sqlserver_linked_server_script(&saved).unwrap();
        for text in [&batch.statements, &sql, &preview] {
            for marker in ["sample", "private", "OpaqueSetting", "VendorKey", "密", "\u{20000}", second] {
                assert!(!text.contains(marker), "fixture data appeared in generated SQL");
            }
        }
        assert_bound_values(&batch, &[provider, password, second]);
        ordered(&sql, &["@provstr = @P1;", "@rmtpassword = @P2;", "@rmtpassword = @P3;"]);
        assert!(!sql.to_ascii_uppercase().contains("ERROR_MESSAGE()"));
        assert!(!preview.contains("@P"));
        assert!(preview.contains("@provstr = N'********'"));
        assert_eq!(preview.matches("@rmtpassword = N'********'").count(), 2);
    }

    #[test]
    fn nested_sp_executesql_forwards_each_rpc_parameter_by_name() {
        let request = request(json!({
            "kind": "saveLogins", "name": "Fixture", "logins": [
                {"localLogin": "one", "usesSelf": false, "remoteUser": "reader", "remotePassword": "fixture-bound-one"},
                {"localLogin": null, "usesSelf": true},
                {"localLogin": "two", "usesSelf": false, "remoteUser": "reader", "remotePassword": "fixture-bound-two"},
                {"localLogin": "three", "usesSelf": false, "remoteUser": "reader", "remotePassword": "fixture-bound-three"}
            ]
        })).unwrap();
        let batch = build_statements(&request, false).unwrap();
        assert_bound_values(&batch, &["fixture-bound-one", "fixture-bound-two", "fixture-bound-three"]);
        let sql = wrap(&batch).unwrap();
        ordered(
            &sql,
            &[
                "EXEC sys.sp_executesql N'",
                "@locallogin = N''one''",
                "@rmtpassword = @P1;",
                "@locallogin = NULL, @useself = N''TRUE'';",
                "@locallogin = N''two''",
                "@rmtpassword = @P2;",
                "@locallogin = N''three''",
                "@rmtpassword = @P3;",
                "', N'@P1 nvarchar(4000), @P2 nvarchar(4000), @P3 nvarchar(4000)', @P1 = @P1, @P2 = @P2, @P3 = @P3;",
            ],
        );
        assert!(!sql.contains("fixture-bound-"));
        assert!(!sql.to_ascii_uppercase().contains("ERROR_MESSAGE()"));
    }

    #[test]
    fn the_script_preview_masks_every_secret() {
        for provider in
            ["SERVER=fixture-source;Password=fixture-value", "PWD = fixture-value", "Data Source=fixture-source", ""]
        {
            let request = request(json!({
                "kind": "create", "name": "ERP", "provider": "MSOLEDBSQL", "dataSource": "erp",
                "providerString": provider,
                "logins": [{"localLogin": null, "usesSelf": false, "remoteUser": "app", "remotePassword": "fixture-login-value"}]
            }))
            .unwrap();
            let preview = build_statements(&request, true).unwrap();
            assert!(preview.parameters.is_empty());
            let script = sqlserver_linked_server_script(&request).unwrap();
            assert!(preview.statements == script, "script differs from its preview batch");
            assert!(!script.contains("fixture-"));
            assert!(!script.contains("@P1"));
            assert!(script.contains("@provstr = N'********';"));
            assert!(script.contains("@rmtuser = N'app', @rmtpassword = N'********';"));
        }
    }

    #[test]
    fn existing_servers_only_accept_login_and_option_changes_or_an_explicit_drop() {
        let drop = request(json!({"kind": "drop", "name": "ERP"})).unwrap();
        let batch = build_statements(&drop, false).unwrap();
        assert!(batch.parameters.is_empty());
        ordered(
            &batch.statements,
            &[
                "IF NOT EXISTS (SELECT 1 FROM master.dbo.sysservers WHERE srvname = N'ERP' AND srvid <> 0 AND isremote = 0)",
                "EXEC @dbx_rc = master.dbo.sp_dropserver @server = N'ERP', @droplogins = N'droplogins';",
                "IF @dbx_rc <> 0 RAISERROR(", "SET @dbx_completed = @dbx_completed + 1;",
            ],
        );
        let sql = wrap(&batch).unwrap();
        assert!(!sql.contains("sp_addlinkedserver"));
        assert_eq!(sql.matches("sp_dropserver ").count(), 1);

        let options = request(json!({"kind": "saveOptions", "name": "ERP", "options": [{"name": "collationName", "value": "Latin1_General_BIN"}]})).unwrap();
        let batch = build_statements(&options, false).unwrap();
        assert!(batch.parameters.is_empty());
        assert!(batch.statements.contains("@optname = N'collation name', @optvalue = N'Latin1_General_BIN';"));
        let sql = wrap(&batch).unwrap();
        assert_eq!(sql.matches("EXEC @dbx_rc = master.dbo.sp_serveroption ").count(), 1);
        for forbidden in ["@P1", "sp_addlinkedsrvlogin", "sp_droplinkedsrvlogin", "sp_addlinkedserver", "sp_dropserver"]
        {
            assert!(!sql.contains(forbidden), "{forbidden} in saveOptions");
        }
    }

    #[test]
    fn bound_values_obey_utf16_limits_and_reject_nul_in_execute_and_preview() {
        let create = |provider: &str, password: &str| {
            request(json!({
                "kind": "create", "name": "Fixture", "provider": "MSOLEDBSQL", "providerString": provider,
                "logins": [{"usesSelf": false, "remoteUser": "reader", "remotePassword": password}]
            }))
            .unwrap()
        };
        let provider = format!("{}'\u{20000}", "v".repeat(3_997));
        let password = format!("{}'\u{20000}", "p".repeat(125));
        let at_limit = create(&provider, &password);
        let batch = build_statements(&at_limit, false).unwrap();
        assert_bound_values(&batch, &[provider.as_str(), password.as_str()]);
        assert!(build_statements(&at_limit, true).unwrap().parameters.is_empty());

        for invalid in [
            create(&format!("{provider}x"), &password),
            create(&provider, &format!("{password}x")),
            create("fixture\0provider", &password),
            create(&provider, "fixture\0password"),
            create(&provider, ""),
        ] {
            for preview in [false, true] {
                assert!(build_statements(&invalid, preview).is_err());
            }
        }
    }

    #[test]
    fn invalid_requests_never_reach_sql() {
        for value in [
            json!({"kind": "create", "name": "line\nbreak"}),
            json!({"kind": "create", "name": "ERP", "options": [{"name": "rpc", "value": "maybe"}]}),
            json!({"kind": "create", "name": "ERP", "options": [{"name": "connectTimeout", "value": "-1"}]}),
            json!({"kind": "create", "name": "ERP", "logins": [{"localLogin": "app", "usesSelf": false, "remoteUser": "remote"}]}),
            json!({"kind": "create", "name": "ERP", "logins": [{"localLogin": "app", "usesSelf": false, "remotePassword": "p"}]}),
            json!({"kind": "create", "name": "ERP", "sql": "DROP SERVER ERP"}),
            json!({"kind": "saveOptions", "name": "ERP", "options": [{"name": "dataAccess", "value": "true", "extra": 1}]}),
            json!({"kind": "saveOptions", "name": "ERP", "logins": [{"localLogin": null, "remove": true}]}),
        ] {
            let outcome = request(value).and_then(|request| build_statements(&request, false).map(|_| ()));
            assert!(outcome.is_err());
        }
    }

    #[test]
    fn driver_write_results_map_to_linked_server_outcomes() {
        for (result, status) in [
            (SqlServerLinkedWriteResult::Applied, "applied"),
            (SqlServerLinkedWriteResult::EncryptionRequired, "encryptionRequired"),
            (SqlServerLinkedWriteResult::Unknown, "unknown"),
        ] {
            let outcome = SqlServerLinkedServerOutcome::from(result);
            assert_eq!(serde_json::to_value(outcome).unwrap(), json!({"status": status}));
        }
    }

    #[test]
    fn server_errors_serialize_known_and_unknown_completed_operations() {
        for (message, completed) in
            [(Some("The OLE DB provider is not registered."), Some(2)), (None, Some(0)), (None, None)]
        {
            let outcome = SqlServerLinkedServerOutcome::from(SqlServerLinkedWriteResult::ServerError {
                code: 7416,
                message: message.map(str::to_owned),
                completed_operations: completed,
            });
            assert_eq!(
                serde_json::to_value(outcome).unwrap(),
                json!({
                    "status": "serverError", "code": 7416, "message": message, "completedOperations": completed,
                })
            );
        }
    }
}
