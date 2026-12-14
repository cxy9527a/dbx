//! Typed SQL Server instance security mutations. SQL and passwords stay off the query/history path.

use std::fmt::Write as _;

use serde::Deserialize;

use crate::connection::{
    connection_configs_session_credentials_compatible, sqlserver_uses_legacy_driver, task_client_session_id, AppState,
    PoolKind,
};
pub use crate::db::sqlserver::SqlServerSecurityOutcome;
use crate::db::sqlserver::SqlServerSession;
use crate::models::connection::DatabaseType;
use crate::transfer::{quote_identifier, quote_string_literal};

// Deliberately not Debug or Serialize: SaveLogin can carry cleartext passwords.
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum SqlServerSecurityRequest {
    SaveLogin {
        name: String,
        principal_id: Option<i32>,
        password: Option<String>,
        old_password: Option<String>,
        must_change: Option<bool>,
        default_database: Option<String>,
        default_language: Option<String>,
        policy: Option<PasswordPolicy>,
        enabled: Option<bool>,
        connect: Option<ConnectAction>,
        connect_grantor: Option<String>,
        #[serde(default)]
        roles: Vec<Membership>,
        #[serde(default)]
        mappings: Vec<Mapping>,
        #[serde(default)]
        permissions: Vec<Permission>,
    },
    DropLogin {
        name: String,
        principal_id: i32,
    },
    SaveRole {
        name: String,
        principal_id: Option<i32>,
        #[serde(default)]
        members: Vec<Membership>,
    },
    DropRole {
        name: String,
        principal_id: i32,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PasswordPolicy {
    check_policy: bool,
    check_expiration: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConnectAction {
    Grant,
    Deny,
    Revoke,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Membership {
    name: String,
    add: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Mapping {
    database: String,
    user: String,
    action: MappingAction,
    default_schema: Option<String>,
    #[serde(default)]
    roles: Vec<Membership>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum MappingAction {
    Keep,
    Create,
    Drop,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Permission {
    target: PermissionTarget,
    target_name: Option<String>,
    permission: String,
    action: PermissionAction,
    grantor: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum PermissionTarget {
    Server,
    Login,
    Role,
    Endpoint,
    AvailabilityGroup,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum PermissionAction {
    Grant,
    GrantOption,
    Deny,
    Revoke,
}

pub async fn apply_sqlserver_security(
    state: &AppState,
    connection_id: &str,
    request: SqlServerSecurityRequest,
) -> SqlServerSecurityOutcome {
    match apply_security_batch(state, connection_id, request).await {
        Ok(result) => result,
        Err(reason) => SqlServerSecurityOutcome::Rejected { reason },
    }
}

async fn apply_security_batch(
    state: &AppState,
    connection_id: &str,
    request: SqlServerSecurityRequest,
) -> Result<SqlServerSecurityOutcome, String> {
    let check_connection = || async {
        let configs = state.configs.read().await;
        let config = configs.get(connection_id).ok_or("Connection config not found")?;
        if config.read_only {
            return Err("SQL Server security changes are not allowed on a read-only connection.");
        }
        if config.db_type != DatabaseType::SqlServer || sqlserver_uses_legacy_driver(config) {
            return Err(
                "SQL Server instance security requires the native SQL Server driver; legacy drivers are unsupported.",
            );
        }
        Ok(config.clone())
    };
    let original_config = check_connection().await?;
    let sets_password = matches!(&request, SqlServerSecurityRequest::SaveLogin { password: Some(_), .. });
    let sql = build_batch(request)?;
    let database = Some("master");
    let session_id = task_client_session_id("sqlserver-security", &uuid::Uuid::new_v4().to_string());
    let _cleanup = state
        .workload_session_pool_cleanup_guard(connection_id, database, &session_id)
        .await
        .ok_or("Could not reserve a dedicated SQL Server security session.")?;
    let session =
        if sets_password { SqlServerSession::DirectLoginPasswordChange } else { SqlServerSession::Configured(None) };
    let key = match state.get_or_create_sqlserver_security_pool(connection_id, &session_id, session).await {
        Ok(key) => key,
        Err(error) => return Ok(SqlServerSecurityOutcome::connection_failed(&error, sets_password)),
    };
    let result = async {
        let client = match state.pool_handle(&key).await {
            Some(PoolKind::SqlServer(client)) => client,
            _ => return Err("A native SQL Server security session is unavailable.".into()),
        };
        let mut client = client.lock().await;
        let current_config = check_connection().await?;
        if !connection_configs_session_credentials_compatible(&original_config, &current_config) {
            return Err(
                "The SQL Server connection changed; reload its security metadata before applying changes.".into()
            );
        }
        let outcome = tokio::time::timeout(
            std::time::Duration::from_secs(60),
            client.execute_security_batch(&sql, sets_password),
        )
        .await
        .unwrap_or(SqlServerSecurityOutcome::Unknown);
        Ok(outcome)
    }
    .await;
    state.detach_pool_by_key(&key, false).await;
    result
}

fn ident(name: &str) -> Result<String, String> {
    if name.trim().is_empty() || name.chars().any(char::is_control) || name.encode_utf16().count() > 128 {
        return Err("Invalid SQL Server identifier (expected 1–128 UTF-16 units).".into());
    }
    Ok(quote_identifier(name, &DatabaseType::SqlServer))
}

fn literal(value: &str) -> String {
    format!("N{}", quote_string_literal(value))
}

fn password_literal(value: &str) -> Result<String, String> {
    if value.is_empty() || value.contains(['\0', '\'', '\n', '\r']) || value.encode_utf16().count() > 128 {
        return Err(
            "A SQL login password must contain 1–128 UTF-16 units without single quotes, NUL, or line breaks.".into()
        );
    }
    Ok(literal(value))
}

fn principal_id(id: i32) -> Result<i32, String> {
    if id <= 0 {
        return Err("Invalid server principal ID.".into());
    }
    Ok(id)
}

fn principal_name(name: &str) -> Result<String, String> {
    if name.trim_end().eq_ignore_ascii_case("public") || name.starts_with("##") {
        return Err("Protected server principal.".into());
    }
    ident(name)
}

const SQL_LOGIN: &str = "type = 'S' AND principal_id <> 1 AND LEFT(name, 2) <> N'##' \
    AND sid <> SUSER_SID() AND name <> ORIGINAL_LOGIN()";
const CUSTOM_ROLE: &str = "type = 'R' AND is_fixed_role = 0 AND name <> N'public'";

fn guard(sql: &mut String, condition: &str, code: u32) {
    writeln!(sql, "IF {condition} THROW {code}, N'DBX SQL Server security safety check failed.', 1;").unwrap();
}

fn principal_guard(sql: &mut String, name: &str, id: Option<i32>, predicate: &str) -> Result<(), String> {
    let id = id.map(principal_id).transpose()?.map(|id| format!(" AND principal_id = {id}")).unwrap_or_default();
    guard(
        sql,
        &format!(
            "NOT EXISTS (SELECT 1 FROM sys.server_principals WHERE name = {}{id} AND ({predicate}))",
            literal(name)
        ),
        51021,
    );
    Ok(())
}

fn membership(sql: &mut String, scope: &str, role: &str, member: &str, add: bool) {
    let action = if add { "ADD" } else { "DROP" };
    writeln!(sql, "ALTER {scope}ROLE {role} {action} MEMBER {member};").unwrap();
}

fn build_batch(request: SqlServerSecurityRequest) -> Result<String, String> {
    let mut sql = String::new();
    match request {
        SqlServerSecurityRequest::SaveLogin {
            name,
            principal_id,
            password,
            old_password,
            must_change,
            default_database,
            default_language,
            policy,
            enabled,
            connect,
            connect_grantor,
            roles,
            mappings,
            permissions,
        } => {
            let login = principal_name(&name)?;
            if name.contains('\\') {
                return Err("A SQL login name cannot contain a backslash.".into());
            }
            let new = principal_id.is_none();
            let must_change = must_change.unwrap_or(false);
            if new && password.is_none() {
                return Err("A password is required for a new SQL login.".into());
            }
            if old_password.is_some() && (new || password.is_none() || must_change) {
                return Err("oldPassword requires an existing login, a new password, and no MUST_CHANGE.".into());
            }
            if let Some(policy) = &policy {
                if policy.check_expiration && !policy.check_policy {
                    return Err("Password expiration requires password policy.".into());
                }
            }
            let both_on = policy.as_ref().is_some_and(|policy| policy.check_policy && policy.check_expiration);
            if must_change && (password.is_none() || ((new || policy.is_some()) && !both_on)) {
                return Err(
                    "MUST_CHANGE requires a new password and both password policy and expiration enabled.".into()
                );
            }
            if !new {
                principal_guard(&mut sql, &name, principal_id, SQL_LOGIN)?;
                if must_change && policy.is_none() {
                    guard(&mut sql, &format!("NOT EXISTS (SELECT 1 FROM sys.sql_logins WHERE principal_id = {} AND is_policy_checked = 1 AND is_expiration_checked = 1)", principal_id.unwrap()), 51022);
                }
            }
            let mut options = Vec::new();
            if let Some(password) = password {
                let mut option = format!("PASSWORD = {}", password_literal(&password)?);
                if let Some(old) = old_password {
                    write!(option, " OLD_PASSWORD = {}", password_literal(&old)?).unwrap();
                } else if must_change {
                    option.push_str(" MUST_CHANGE");
                }
                options.push(option);
            }
            if let Some(database) = default_database {
                options.push(format!("DEFAULT_DATABASE = {}", ident(&database)?));
            }
            if let Some(language) = default_language {
                options.push(format!("DEFAULT_LANGUAGE = {}", ident(&language)?));
            }
            if let Some(policy) = policy {
                options.push(format!("CHECK_POLICY = {}", if policy.check_policy { "ON" } else { "OFF" }));
                options.push(format!("CHECK_EXPIRATION = {}", if policy.check_expiration { "ON" } else { "OFF" }));
            }
            if !options.is_empty() {
                let verb = if new { "CREATE" } else { "ALTER" };
                writeln!(sql, "{verb} LOGIN {login} WITH {};", options.join(", ")).unwrap();
            }
            if new {
                principal_guard(&mut sql, &name, None, SQL_LOGIN)?;
            }
            for role in roles {
                let ident = ident(&role.name)?;
                principal_guard(&mut sql, &role.name, None, "type = 'R' AND name <> N'public'")?;
                membership(&mut sql, "SERVER ", &ident, &login, role.add);
            }
            if !mappings.is_empty() {
                writeln!(sql, "DECLARE @login_sid varbinary(85) = SUSER_SID({});", literal(&name)).unwrap();
                guard(&mut sql, "@login_sid IS NULL", 51023);
                for mapping in mappings {
                    append_mapping(&mut sql, mapping, &login)?;
                }
            }
            for permission in permissions {
                append_permission(&mut sql, permission, &login)?;
            }
            if let Some(connect) = connect {
                let grantor = grantor_clause(connect_grantor)?;
                match connect {
                    ConnectAction::Grant if new => {} // CREATE LOGIN already grants CONNECT SQL.
                    ConnectAction::Grant => writeln!(sql, "GRANT CONNECT SQL TO {login}{grantor};").unwrap(),
                    ConnectAction::Deny => writeln!(sql, "DENY CONNECT SQL TO {login}{grantor};").unwrap(),
                    ConnectAction::Revoke => writeln!(sql, "REVOKE CONNECT SQL FROM {login}{grantor};").unwrap(),
                }
            }
            if let Some(enabled) = enabled {
                let action = if enabled { "ENABLE" } else { "DISABLE" };
                writeln!(sql, "ALTER LOGIN {login} {action};").unwrap();
            }
        }
        SqlServerSecurityRequest::DropLogin { name, principal_id } => {
            let login = principal_name(&name)?;
            principal_guard(&mut sql, &name, Some(principal_id), SQL_LOGIN)?;
            writeln!(sql, "DROP LOGIN {login};").unwrap();
        }
        SqlServerSecurityRequest::SaveRole { name, principal_id, members } => {
            let role = if principal_id.is_none() { principal_name(&name)? } else { ident(&name)? };
            if principal_id.is_none() {
                writeln!(sql, "CREATE SERVER ROLE {role};").unwrap();
            }
            principal_guard(&mut sql, &name, principal_id, "type = 'R' AND name <> N'public'")?;
            for member in members {
                let member_ident = principal_name(&member.name)?;
                let distinct = literal(&name);
                principal_guard(
                    &mut sql,
                    &member.name,
                    None,
                    &format!("name <> {distinct} AND (({SQL_LOGIN}) OR ({CUSTOM_ROLE}))"),
                )?;
                membership(&mut sql, "SERVER ", &role, &member_ident, member.add);
            }
        }
        SqlServerSecurityRequest::DropRole { name, principal_id: id } => {
            let role = principal_name(&name)?;
            principal_guard(&mut sql, &name, Some(id), CUSTOM_ROLE)?;
            guard(&mut sql, &format!("EXISTS (SELECT 1 FROM sys.server_role_members WHERE role_principal_id = {id} OR member_principal_id = {id})"), 51024);
            writeln!(sql, "DROP SERVER ROLE {role};").unwrap();
        }
    }

    // A lower compile scope makes DDL compilation errors catchable by the outer batch.
    Ok(format!(
        "IF @@TRANCOUNT <> 0 BEGIN SELECT 51020 AS dbx_security_result; RETURN; END;\n\
         IF ISNULL(CAST(SERVERPROPERTY(N'EngineEdition') AS int), 0) NOT IN (1, 2, 3, 4)\n\
         OR ISNULL(CONVERT(int, PARSENAME(CONVERT(varchar(128), SERVERPROPERTY(N'ProductVersion')), 4)), 0) < 11\n\
         BEGIN SELECT 51026 AS dbx_security_result; RETURN; END;\n\
         SET IMPLICIT_TRANSACTIONS OFF;\nSET XACT_ABORT ON;\nSET NOCOUNT ON;\nUSE [master];\n\
         IF ISNULL(DB_ID(), 0) <> 1 BEGIN SELECT 51027 AS dbx_security_result; RETURN; END;\n\
         DECLARE @dbx_security_result int = 0;\n\
         BEGIN TRY\nBEGIN TRANSACTION;\nEXEC sys.sp_executesql {};\nCOMMIT TRANSACTION;\n\
         END TRY\nBEGIN CATCH\nIF XACT_STATE() <> 0 ROLLBACK TRANSACTION;\nSET @dbx_security_result = ERROR_NUMBER();\nEND CATCH;\n\
         SELECT @dbx_security_result AS dbx_security_result;",
        literal(&sql),
    ))
}

fn append_mapping(sql: &mut String, mapping: Mapping, login: &str) -> Result<(), String> {
    let db = ident(&mapping.database)?;
    let user = ident(&mapping.user)?;
    let name = literal(&mapping.user);
    let mut inner = String::new();
    guard(&mut inner, &format!("{name} IN (N'dbo', N'guest', N'INFORMATION_SCHEMA', N'sys', N'public')"), 51023);
    match mapping.action {
        MappingAction::Create => {
            writeln!(inner, "CREATE USER {user} FOR LOGIN {login};").unwrap();
        }
        MappingAction::Keep | MappingAction::Drop => {}
    }
    guard(&mut inner, &format!("NOT EXISTS (SELECT 1 FROM sys.database_principals WHERE name = {name} AND principal_id > 4 AND type = 'S' AND authentication_type = 1 AND sid = @login_sid)"), 51023);
    if matches!(mapping.action, MappingAction::Drop) {
        if mapping.default_schema.is_some() || !mapping.roles.is_empty() {
            return Err("A drop mapping cannot also change the default schema or database roles.".into());
        }
        writeln!(inner, "DROP USER {user};").unwrap();
    } else {
        if let Some(schema) = mapping.default_schema {
            writeln!(inner, "ALTER USER {user} WITH DEFAULT_SCHEMA = {};", ident(&schema)?).unwrap();
        }
        for role in mapping.roles {
            let role_ident = ident(&role.name)?;
            guard(&mut inner, &format!("NOT EXISTS (SELECT 1 FROM sys.database_principals WHERE type = 'R' AND name <> N'public' AND name = {})", literal(&role.name)), 51023);
            membership(&mut inner, "", &role_ident, &user, role.add);
        }
    }
    writeln!(
        sql,
        "EXEC {db}.sys.sp_executesql {}, N'@login_sid varbinary(85)', @login_sid = @login_sid;",
        literal(&inner)
    )
    .unwrap();
    Ok(())
}

fn append_permission(sql: &mut String, change: Permission, login: &str) -> Result<(), String> {
    let permission = change.permission;
    if permission.len() > 60
        || !permission.split(' ').all(|word| !word.is_empty() && word.bytes().all(|c| c.is_ascii_uppercase()))
        || permission == "CONNECT SQL"
    {
        return Err("Invalid server permission; manage CONNECT SQL via connect.".into());
    }
    let class = match change.target {
        PermissionTarget::Server => "SERVER",
        PermissionTarget::Login => "LOGIN",
        PermissionTarget::Role => "SERVER ROLE",
        PermissionTarget::Endpoint => "ENDPOINT",
        PermissionTarget::AvailabilityGroup => "AVAILABILITY GROUP",
    };
    let target = match (class, change.target_name) {
        ("SERVER", None) => String::new(),
        ("SERVER", Some(_)) | (_, None) => return Err("Invalid targetName for server permission target.".into()),
        (_, Some(name)) => format!(" ON {class}::{}", ident(&name)?),
    };
    guard(
        sql,
        &format!(
            "NOT EXISTS (SELECT 1 FROM sys.fn_builtin_permissions(N'{class}') WHERE permission_name = {})",
            literal(&permission)
        ),
        51025,
    );
    let (verb, direction, grant_option) = match change.action {
        PermissionAction::Grant => ("GRANT", "TO", ""),
        PermissionAction::GrantOption => ("GRANT", "TO", " WITH GRANT OPTION"),
        PermissionAction::Deny => ("DENY", "TO", ""),
        PermissionAction::Revoke => ("REVOKE", "FROM", ""),
    };
    let grantor = grantor_clause(change.grantor)?;
    writeln!(sql, "{verb} {permission}{target} {direction} {login}{grant_option}{grantor};").unwrap();
    Ok(())
}

fn grantor_clause(grantor: Option<String>) -> Result<String, String> {
    grantor.map(|name| ident(&name).map(|name| format!(" AS {name}"))).transpose().map(Option::unwrap_or_default)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn batch(value: Value) -> Result<String, String> {
        build_batch(serde_json::from_value(value).map_err(|_| "Invalid request.")?)
    }

    fn ordered(sql: &str, fragments: &[&str]) {
        let mut rest = sql;
        for fragment in fragments {
            rest = rest.split_once(fragment).expect(fragment).1;
        }
    }

    #[test]
    fn create_login_orders_changes_in_one_atomic_batch_and_quotes_each_scope() {
        let placeholder = ['x', 'y'].iter().collect::<String>();
        let sql = batch(json!({
            "kind": "saveLogin", "name": "login]'α", "password": placeholder,
            "mustChange": true, "policy": {"checkPolicy": true, "checkExpiration": true},
            "defaultDatabase": "db]α", "defaultLanguage": "British English", "enabled": false,
            "roles": [{"name": "dbcreator", "add": true}],
            "mappings": [{"database": "db]α", "user": "user]'α", "action": "create",
                "defaultSchema": "works]", "roles": [{"name": "db_datareader", "add": true}]}],
            "permissions": [{"target": "availabilityGroup", "targetName": "ag]a",
                "permission": "VIEW DEFINITION", "action": "grantOption"}], "connect": "deny"
        }))
        .unwrap();
        ordered(
            &sql,
            &[
                "IF @@TRANCOUNT <> 0",
                "SET IMPLICIT_TRANSACTIONS OFF",
                "USE [master]",
                "BEGIN TRY",
                "BEGIN TRANSACTION",
                "EXEC sys.sp_executesql N'",
                "CREATE LOGIN [login]]''α]",
                &format!("PASSWORD = {}", literal(&placeholder).replace('\'', "''")),
                "MUST_CHANGE",
                "DEFAULT_DATABASE = [db]]α]",
                "DEFAULT_LANGUAGE = [British English]",
                "CHECK_POLICY = ON, CHECK_EXPIRATION = ON",
                "ALTER SERVER ROLE [dbcreator] ADD MEMBER",
                "EXEC [db]]α].sys.sp_executesql",
                "CREATE USER [user]]''''α] FOR LOGIN [login]]''''α]",
                "sid = @login_sid",
                "ALTER USER [user]]''''α] WITH DEFAULT_SCHEMA = [works]]]",
                "ALTER ROLE [db_datareader] ADD MEMBER",
                "sys.fn_builtin_permissions",
                "GRANT VIEW DEFINITION ON AVAILABILITY GROUP::[ag]]a] TO [login]]''α] WITH GRANT OPTION",
                "DENY CONNECT SQL",
                "ALTER LOGIN [login]]''α] DISABLE",
                "COMMIT TRANSACTION",
                "BEGIN CATCH",
                "ROLLBACK TRANSACTION",
                "SET @dbx_security_result = ERROR_NUMBER()",
                "SELECT @dbx_security_result AS dbx_security_result",
            ],
        );
    }

    #[test]
    fn drop_only_targets_the_guarded_principal_or_explicit_sid_matched_mapping() {
        let drop_login = batch(json!({"kind":"dropLogin","name":"archived","principalId":55})).unwrap();
        ordered(
            &drop_login,
            &[
                "principal_id = 55",
                "type = ''S''",
                "principal_id <> 1",
                "SUSER_SID()",
                "ORIGINAL_LOGIN()",
                "DROP LOGIN [archived]",
            ],
        );
        assert!(!drop_login.contains("DROP USER"));

        let drop_role = batch(json!({"kind":"dropRole","name":"custom","principalId":60})).unwrap();
        ordered(
            &drop_role,
            &["principal_id = 60", "is_fixed_role = 0", "sys.server_role_members", "DROP SERVER ROLE [custom]"],
        );
        assert!(!drop_role.contains("DROP MEMBER"));
        assert!(!drop_role.contains("CASCADE"));

        let drop_mapping = batch(json!({"kind":"saveLogin","name":"archived","principalId":55,
            "mappings":[{"database":"app","user":"old mapping","action":"drop"}]}))
        .unwrap();
        ordered(
            &drop_mapping,
            &[
                "EXEC [app].sys.sp_executesql",
                "principal_id > 4",
                "authentication_type = 1",
                "sid = @login_sid",
                "DROP USER [old mapping]",
            ],
        );
        assert!(!drop_mapping.contains("DROP LOGIN"));
    }

    #[test]
    fn validates_wire_shape_password_dependencies_and_permission_tokens() {
        let placeholder = ['x', 'y'].iter().collect::<String>();
        for value in [
            json!({"kind":"saveLogin","name":"new"}),
            json!({"kind":"saveLogin","name":"new","password":placeholder,"mustChange":true}),
            json!({"kind":"saveLogin","name":"existing","principalId":55,"oldPassword":placeholder}),
            json!({"kind":"saveLogin","name":"existing","principalId":55,"policy":{"checkPolicy":false,"checkExpiration":true}}),
            json!({"kind":"saveLogin","name":"##MS_system##","password":placeholder}),
            json!({"kind":"dropRole","name":"PuBlIc","principalId":2}),
            json!({"kind":"dropLogin","name":"archived","principalId":0}),
            json!({"kind":"saveRole","name":"custom","sql":"SELECT 1"}),
            json!({"kind":"saveRole","name":"a".repeat(129)}),
            json!({"kind":"saveLogin","name":"existing","principalId":55,"mappings":[{"database":"app","user":"u","action":"drop","defaultSchema":"app"}]}),
        ] {
            assert!(batch(value).is_err());
        }
        for permission in ["CONNECT SQL", "VIEW  DEFINITION", "VIEW DEFINITION;", "view definition"] {
            assert!(batch(json!({"kind":"saveLogin","name":"existing","principalId":55,
                "permissions":[{"target":"server","permission":permission,"action":"grant"}]}))
            .is_err());
        }
    }

    #[test]
    fn role_members_are_checked_and_new_login_uses_implicit_connect_grant() {
        let sql = batch(json!({"kind":"saveRole","name":"custom","members":[{"name":"member","add":true}]})).unwrap();
        ordered(
            &sql,
            &[
                "CREATE SERVER ROLE [custom]",
                "name <> N''custom''",
                "ORIGINAL_LOGIN()",
                "is_fixed_role = 0",
                "ALTER SERVER ROLE [custom] ADD MEMBER [member]",
            ],
        );
        let placeholder = 'x'.to_string();
        let sql = batch(json!({"kind":"saveLogin","name":"new","password":placeholder,"connect":"grant"})).unwrap();
        assert!(!sql.contains("GRANT CONNECT SQL"));

        let sql = batch(
            json!({"kind":"saveLogin","name":"reader","principalId":55,"connect":"revoke","connectGrantor":"dba]name"}),
        )
        .unwrap();
        assert!(sql.contains("REVOKE CONNECT SQL FROM [reader] AS [dba]]name];"));
    }
}
