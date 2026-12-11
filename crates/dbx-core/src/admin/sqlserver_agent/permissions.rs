use super::{db, run, AppState, Row, SqlServerAgentRequest};
use serde::Serialize;
use serde_json::Value;

#[cfg(test)]
mod tests;

const ROLES_SQL: &str = "SELECT IS_SRVROLEMEMBER(N'sysadmin') AS is_sysadmin, \
    IS_MEMBER(N'SQLAgentUserRole') AS is_agent_user, IS_MEMBER(N'SQLAgentReaderRole') AS is_agent_reader, \
    IS_MEMBER(N'SQLAgentOperatorRole') AS is_agent_operator;";
const JOB_COLUMNS: &[&str] =
    &["job_id", "local_origin", "owned", "local_target", "remote_targets", "version_number", "start_step_id"];

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum AgentRole {
    None,
    User,
    Reader,
    Operator,
    Sysadmin,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentJobPermissions {
    pub(super) can_edit: bool,
    can_delete: bool,
    can_start: bool,
    can_start_at_step: bool,
    can_stop: bool,
    can_set_enabled: bool,
}

impl AgentRole {
    pub(super) fn can_create(self) -> bool {
        self != Self::None
    }

    fn permits(self, owned: bool, local_origin: bool, local_target: bool, remote_targets: bool) -> AgentJobPermissions {
        let admin = self == Self::Sysadmin;
        let own_local_job = local_origin && !remote_targets && owned && self.can_create();
        let edit = (admin && local_origin) || own_local_job;
        let operate = edit || (self == Self::Operator && local_origin && !remote_targets);
        let run = (admin || operate) && (local_target || remote_targets);
        AgentJobPermissions {
            can_edit: edit,
            can_delete: edit,
            can_set_enabled: operate,
            can_start: run,
            can_start_at_step: run && local_origin && local_target && !remote_targets,
            can_stop: run,
        }
    }
}

impl AgentJobPermissions {
    pub(super) fn allows(self, request: &SqlServerAgentRequest) -> bool {
        match request {
            SqlServerAgentRequest::SaveJob { job_id, .. } => job_id.is_some() && self.can_edit,
            SqlServerAgentRequest::DeleteJob { .. } => self.can_delete,
            SqlServerAgentRequest::SetEnabled { .. } => self.can_set_enabled,
            SqlServerAgentRequest::StartJob { step_name, .. }
                if step_name.as_deref().is_some_and(|s| !s.trim().is_empty()) =>
            {
                self.can_start_at_step
            }
            SqlServerAgentRequest::StartJob { .. } => self.can_start,
            SqlServerAgentRequest::StopJob { .. } => self.can_stop,
        }
    }
}

pub(super) struct JobAccess {
    pub(super) permissions: AgentJobPermissions,
    pub(super) version: Option<i64>,
    pub(super) start_step: Option<i64>,
}

fn msdb_query(query: &str, params: Option<&str>) -> String {
    let escaped = query.replace('\'', "''");
    let arguments = params.unwrap_or("");
    format!("EXEC msdb.sys.sp_executesql N'{escaped}'{arguments};")
}

fn single_row<'a>(results: &'a [db::QueryResult], columns: &[&str]) -> Option<Row<'a>> {
    let mut sets = results.iter().filter(|set| !set.columns.is_empty());
    let set = sets.next()?;
    if sets.next().is_some()
        || set.truncated
        || set.has_more
        || set.columns.len() != columns.len()
        || !super::has_columns(set, columns)
    {
        return None;
    }
    let [cells] = set.rows.as_slice() else { return None };
    (cells.len() == columns.len()).then_some(Row { columns: &set.columns, cells })
}

fn bit(row: &Row<'_>, name: &str) -> Option<bool> {
    match row.cell(name)? {
        Value::Bool(value) => Some(*value),
        Value::Number(value) => match value.as_i64()? {
            0 => Some(false),
            1 => Some(true),
            _ => None,
        },
        Value::String(s) => match s.as_str() {
            "0" => Some(false),
            "1" => Some(true),
            _ => None,
        },
        _ => None,
    }
}

fn role_from_results(results: &[db::QueryResult]) -> Option<AgentRole> {
    let row = single_row(results, &["is_sysadmin", "is_agent_user", "is_agent_reader", "is_agent_operator"])?;
    if bit(&row, "is_sysadmin")? {
        return Some(AgentRole::Sysadmin);
    }
    if bit(&row, "is_agent_operator")? {
        return Some(AgentRole::Operator);
    }
    if bit(&row, "is_agent_reader")? {
        return Some(AgentRole::Reader);
    }
    Some(if bit(&row, "is_agent_user")? { AgentRole::User } else { AgentRole::None })
}

pub(super) fn role_query() -> String {
    msdb_query(ROLES_SQL, None)
}

pub(super) async fn readable_step_snapshot(state: &AppState, connection_id: &str) -> bool {
    let probe = msdb_query(
        "SELECT HAS_PERMS_BY_NAME(N'dbo.sysjobs', N'OBJECT', N'SELECT') AS job_catalog, \
         HAS_PERMS_BY_NAME(N'dbo.sysjobsteps', N'OBJECT', N'SELECT') AS step_catalog;",
        None,
    );
    let Ok(results) = run(state, connection_id, &probe, 1).await else { return false };
    single_row(&results, &["job_catalog", "step_catalog"])
        .is_some_and(|row| bit(&row, "job_catalog") == Some(true) && bit(&row, "step_catalog") == Some(true))
}

pub(super) async fn read_role(state: &AppState, connection_id: &str) -> Option<AgentRole> {
    role_from_results(&run(state, connection_id, &role_query(), 1).await.ok()?)
}

const JOB_SQL: &str = "SELECT CONVERT(varchar(36), j.job_id) AS job_id, \
    CASE WHEN j.originating_server_id IS NULL THEN NULL WHEN j.originating_server_id = 0 THEN 1 ELSE 0 END AS local_origin, \
    CASE WHEN j.owner_sid IS NULL OR SUSER_SID() IS NULL THEN NULL WHEN j.owner_sid = SUSER_SID() THEN 1 ELSE 0 END AS owned, \
    CASE WHEN EXISTS (SELECT 1 FROM dbo.sysjobservers t WHERE t.job_id = j.job_id AND t.server_id = 0) THEN 1 ELSE 0 END AS local_target, \
    CASE WHEN EXISTS (SELECT 1 FROM dbo.sysjobservers t WHERE t.job_id = j.job_id AND t.server_id <> 0) THEN 1 ELSE 0 END AS remote_targets, \
    j.version_number, j.start_step_id FROM dbo.sysjobs_view j WHERE j.job_id = @id;";

pub(super) fn job_query(id_literal: &str) -> String {
    msdb_query(JOB_SQL, Some(&format!(", N'@id uniqueidentifier', @id = {id_literal}")))
}

fn catalog_denied(error: &str) -> bool {
    let text = error.to_ascii_lowercase();
    text.contains("(code: 229,")
        || text.contains("(code: 230,")
        || text.contains("permission was denied")
        || text.contains("permission denied")
}

fn security_id(value: &str) -> Option<&str> {
    let hex = value.strip_prefix("0x").or_else(|| value.strip_prefix("0X"))?;
    (!hex.is_empty() && hex.len() <= 170 && hex.len() % 2 == 0 && hex.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .then_some(hex)
}

// sp_help_job can expose a permitted job even when direct catalog SELECT is denied.
fn procedure_identity(job: &Row<'_>) -> Option<String> {
    let owner = job.cell("owner")?.as_str()?;
    let origin = job.cell("originating_server")?.as_str()?;
    if owner.is_empty() || origin.is_empty() {
        return None;
    }
    let arguments = format!(
        ", N'@owner nvarchar(128), @origin nvarchar(128)', @owner = {}, @origin = {}",
        super::name_literal(owner, 128).ok()?,
        super::name_literal(origin, 128).ok()?
    );
    Some(msdb_query(
        "SELECT CONVERT(varchar(172), SUSER_SID(), 1) AS caller_sid, CONVERT(varchar(172), SUSER_SID(@owner), 1) AS owner_sid, \
         CASE WHEN SERVERPROPERTY(N'ServerName') IS NULL THEN NULL WHEN CONVERT(nvarchar(128), SERVERPROPERTY(N'ServerName')) = @origin THEN 1 ELSE 0 END AS local_origin;",
        Some(&arguments),
    ))
}

fn reported_job<'a>(results: &'a [db::QueryResult], id: uuid::Uuid) -> Option<Row<'a>> {
    let mut matching = results.iter().filter(|set| {
        super::has_columns(set, &["job_id", "owner", "originating_server", "type", "start_step_id", "version_number"])
    });
    let set = matching.next()?;
    if matching.next().is_some() || set.truncated || set.has_more {
        return None;
    }
    let [cells] = set.rows.as_slice() else { return None };
    let row = Row { columns: &set.columns, cells };
    if cells.len() != set.columns.len() || uuid::Uuid::parse_str(row.cell("job_id")?.as_str()?).ok()? != id {
        return None;
    }
    Some(row)
}

fn from_procedure(job: &Row<'_>, identity: &[db::QueryResult], role: AgentRole) -> Option<JobAccess> {
    let row = single_row(identity, &["caller_sid", "owner_sid", "local_origin"])?;
    let caller = security_id(row.cell("caller_sid")?.as_str()?)?;
    let owner = security_id(row.cell("owner_sid")?.as_str()?)?;
    let local_origin = bit(&row, "local_origin")?;
    let kind = match job.cell("type")? {
        Value::Number(value) => value.as_i64()?,
        Value::String(value) => value.parse::<i64>().ok()?,
        _ => return None,
    };
    if !matches!(kind, 0..=2) {
        return None;
    }
    Some(JobAccess {
        permissions: role.permits(caller.eq_ignore_ascii_case(owner), local_origin, kind == 1, kind == 2),
        version: job.int("version_number"),
        start_step: job.int("start_step_id"),
    })
}

fn help_job_query(id_literal: &str) -> String {
    format!("EXEC msdb.dbo.sp_help_job @job_id = {id_literal}, @job_aspect = N'JOB';")
}

fn job_from_results(results: &[db::QueryResult], id: uuid::Uuid, role: AgentRole) -> Option<JobAccess> {
    let row = single_row(results, JOB_COLUMNS)?;
    let returned = uuid::Uuid::parse_str(row.cell("job_id")?.as_str()?).ok()?;
    if returned != id {
        return None;
    }
    let owned = bit(&row, "owned")?;
    let local_origin = bit(&row, "local_origin")?;
    let local_target = bit(&row, "local_target")?;
    let remote_targets = bit(&row, "remote_targets")?;
    Some(JobAccess {
        permissions: role.permits(owned, local_origin, local_target, remote_targets),
        version: row.int("version_number"),
        start_step: row.int("start_step_id"),
    })
}

pub(super) async fn read_job(
    state: &AppState,
    connection_id: &str,
    job_id: &str,
    id_literal: &str,
) -> Option<JobAccess> {
    let id = uuid::Uuid::parse_str(job_id.trim()).ok()?;
    let role = read_role(state, connection_id).await?;
    match run(state, connection_id, &job_query(id_literal), 1).await {
        Ok(result) => job_from_results(&result, id, role),
        Err(error) if catalog_denied(&error) => {
            let result = run(state, connection_id, &help_job_query(id_literal), 1).await.ok()?;
            let job = reported_job(&result, id)?;
            let identity = run(state, connection_id, &procedure_identity(&job)?, 1).await.ok()?;
            from_procedure(&job, &identity, role)
        }
        Err(_) => None,
    }
}

pub(super) async fn check_write(
    client: &mut db::sqlserver::SqlServerClient,
    request: &SqlServerAgentRequest,
) -> Result<(), String> {
    let job_id = match request {
        SqlServerAgentRequest::SaveJob { job_id, .. } => job_id.as_deref(),
        SqlServerAgentRequest::DeleteJob { job_id }
        | SqlServerAgentRequest::SetEnabled { job_id, .. }
        | SqlServerAgentRequest::StartJob { job_id, .. }
        | SqlServerAgentRequest::StopJob { job_id } => Some(job_id.as_str()),
    };
    let role_result = db::sqlserver::execute_simple_batch_with_max_rows(client, &role_query(), Some(1)).await?;
    let role = role_from_results(&role_result).ok_or("SQL Server Agent role could not be verified in msdb.")?;
    let allowed = if let Some(raw_id) = job_id {
        let id = uuid::Uuid::parse_str(raw_id.trim()).map_err(|_| "Invalid SQL Server Agent job id.")?;
        let id_literal = super::canonical_job_id(raw_id)?;
        let job = match db::sqlserver::execute_simple_batch_with_max_rows(client, &job_query(&id_literal), Some(1))
            .await
        {
            Ok(result) => job_from_results(&result, id, role),
            Err(error) if catalog_denied(&error) => {
                let result =
                    db::sqlserver::execute_simple_batch_with_max_rows(client, &help_job_query(&id_literal), Some(1))
                        .await?;
                let job =
                    reported_job(&result, id).ok_or("SQL Server returned no verifiable Agent job for this ID.")?;
                let query =
                    procedure_identity(&job).ok_or("The job owner or originating server could not be verified.")?;
                let identity = db::sqlserver::execute_simple_batch_with_max_rows(client, &query, Some(1)).await?;
                from_procedure(&job, &identity, role)
            }
            Err(error) => return Err(error),
        };
        job.is_some_and(|job| job.permissions.allows(request))
    } else {
        role.can_create()
    };
    allowed.then_some(()).ok_or_else(|| {
        "SQL Server Agent permissions or job ownership do not allow this action. Refresh the job before continuing."
            .into()
    })
}
