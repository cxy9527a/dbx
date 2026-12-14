//! SQL Server Agent inventory and typed job maintenance under the connected login's msdb permissions.

pub mod catalog;
mod permissions;
pub use permissions::AgentJobPermissions;

use std::fmt::Write as _;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::connection::{
    connection_configs_session_credentials_compatible, sqlserver_uses_legacy_driver, task_client_session_id, AppState,
    PoolKind,
};
use crate::db;
use crate::models::connection::DatabaseType;
use crate::query::{agent_execute_query_params, QueryExecutionOptions};
use crate::schema::agent_metadata_timeout;

const BATCH_TIMEOUT: Duration = Duration::from_secs(30);
const JOB_ROW_LIMIT: usize = 5_000;
const HISTORY_ROW_LIMIT: usize = 500;

const SERVER_PROPERTIES_SQL: &str = "SELECT CAST(SERVERPROPERTY(N'EngineEdition') AS int) AS engine_edition, \
     CAST(SERVERPROPERTY(N'Edition') AS nvarchar(128)) AS edition, \
     CAST(SERVERPROPERTY(N'ProductVersion') AS nvarchar(128)) AS product_version;";

const SERVICE_SQL: &str = "SELECT TOP (1) status FROM sys.dm_server_services \
    WHERE servicename LIKE N'SQL Server Agent%' \
       OR LOWER(REPLACE(filename, NCHAR(34), N'')) + N' ' LIKE N'%[\\/]sqlagent.exe %';";

const JOB_LIST_SQL: &str = "EXEC msdb.dbo.sp_help_job;";

const JOB_ACTIVITY_SQL: &str = "EXEC msdb.dbo.sp_help_jobactivity;";

// The Agent's visibility-filtered view remains readable without its running service or history tables.
const STOPPED_JOB_LIST_SQL: &str = "EXEC msdb.sys.sp_executesql N'\
SELECT j.job_id, j.name, j.enabled, j.description, j.start_step_id, SUSER_SNAME(j.owner_sid) AS owner, j.date_created, j.date_modified \
FROM dbo.sysjobs_view j \
WHERE IS_SRVROLEMEMBER(N''sysadmin'') = 1 OR IS_MEMBER(N''SQLAgentReaderRole'') = 1 OR IS_MEMBER(N''SQLAgentOperatorRole'') = 1 \
   OR (IS_MEMBER(N''SQLAgentUserRole'') = 1 AND j.owner_sid = SUSER_SID() AND j.originating_server_id = 0) \
ORDER BY j.name;';";

const STOPPED_HISTORY_SQL: &str = "EXEC msdb.sys.sp_executesql N'\
SELECT j.job_id, h.run_date AS last_run_date, h.run_time AS last_run_time, h.run_status AS last_run_outcome \
FROM dbo.sysjobs_view j OUTER APPLY (SELECT TOP (1) h.run_date, h.run_time, h.run_status FROM dbo.sysjobhistory h \
WHERE h.job_id = j.job_id AND h.step_id = 0 ORDER BY h.instance_id DESC) h ORDER BY j.name;';";

const STOPPED_SCHEDULE_SQL: &str = "EXEC msdb.sys.sp_executesql N'\
SELECT j.job_id, s.next_run_date, s.next_run_time FROM dbo.sysjobs_view j \
OUTER APPLY (SELECT TOP (1) js.next_run_date, js.next_run_time FROM dbo.sysjobschedules js JOIN dbo.sysschedules d ON d.schedule_id = js.schedule_id \
WHERE js.job_id = j.job_id AND j.enabled = 1 AND d.enabled = 1 AND js.next_run_date > 0 ORDER BY js.next_run_date, js.next_run_time) s ORDER BY j.name;';";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SqlServerAgentStatus {
    Available,
    Unsupported,
    Denied,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SqlServerAgentServiceState {
    Running,
    Stopped,
    Unknown,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum SqlServerAgentOutcome {
    Applied,
    Rejected { reason: String },
    ServerError { code: u32, message: Option<String> },
    Unknown,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlServerAgentOverview {
    pub status: SqlServerAgentStatus,
    pub reason: Option<String>,
    pub engine_edition: Option<i64>,
    pub edition: Option<String>,
    pub product_version: Option<String>,
    pub service: SqlServerAgentServiceState,
    pub can_create_jobs: Option<bool>,
    pub jobs: Vec<SqlServerAgentJob>,
    pub jobs_truncated: bool,
    pub activity_reason: Option<String>,
    pub history_reason: Option<String>,
    pub schedules_reason: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlServerAgentNotification {
    pub level: Option<i64>,
    pub operator: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlServerAgentNotifications {
    pub event_log: SqlServerAgentNotification,
    pub email: SqlServerAgentNotification,
    pub net_send: SqlServerAgentNotification,
    pub pager: SqlServerAgentNotification,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlServerAgentJob {
    pub notifications: Option<SqlServerAgentNotifications>,
    pub job_id: String,
    pub name: String,
    pub enabled: bool,
    pub description: Option<String>,
    pub owner: Option<String>,
    pub category: Option<String>,
    pub start_step_id: Option<i64>,
    pub date_created: Option<String>,
    pub date_modified: Option<String>,
    pub last_run_date: Option<i64>,
    pub last_run_time: Option<i64>,
    pub last_run_outcome: Option<i64>,
    pub next_run_date: Option<i64>,
    pub next_run_time: Option<i64>,
    pub current_execution_status: Option<i64>,
    pub current_execution_step: Option<String>,
    pub current_retry_attempt: Option<i64>,
    pub has_step: bool,
    pub has_schedule: bool,
    pub start_execution_date: Option<String>,
    pub stop_execution_date: Option<String>,
    pub next_scheduled_run_date: Option<String>,
    pub last_executed_step_id: Option<i64>,
    pub last_executed_step_date: Option<String>,
    pub last_run_retries: Option<i64>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlServerAgentJobStep {
    pub step_id: i64,
    pub step_name: Option<String>,
    pub subsystem: Option<String>,
    pub command: Option<String>,
    pub database_name: Option<String>,
    pub server: Option<String>,
    pub on_success_action: Option<i64>,
    pub on_success_step_id: Option<i64>,
    pub on_fail_action: Option<i64>,
    pub on_fail_step_id: Option<i64>,
    pub retry_attempts: Option<i64>,
    pub retry_interval: Option<i64>,
    pub output_file_name: Option<String>,
    pub proxy_id: Option<i64>,
    pub proxy_name: Option<String>,
    pub last_run_outcome: Option<i64>,
    pub last_run_duration: Option<i64>,
    pub last_run_retries: Option<i64>,
    pub last_run_date: Option<i64>,
    pub last_run_time: Option<i64>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlServerAgentJobSchedule {
    pub schedule_id: Option<i64>,
    pub schedule_uid: Option<String>,
    pub schedule_name: Option<String>,
    pub enabled: bool,
    pub freq_type: Option<i64>,
    pub freq_interval: Option<i64>,
    pub freq_subday_type: Option<i64>,
    pub freq_subday_interval: Option<i64>,
    pub freq_relative_interval: Option<i64>,
    pub freq_recurrence_factor: Option<i64>,
    pub active_start_date: Option<i64>,
    pub active_start_time: Option<i64>,
    pub active_end_date: Option<i64>,
    pub active_end_time: Option<i64>,
    pub next_run_date: Option<i64>,
    pub next_run_time: Option<i64>,
    pub shared_job_count: i64,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlServerAgentJobHistory {
    pub instance_id: i64,
    pub step_id: Option<i64>,
    pub step_name: Option<String>,
    pub run_status: Option<i64>,
    pub run_date: Option<i64>,
    pub run_time: Option<i64>,
    pub run_duration: Option<i64>,
    pub retries_attempted: Option<i64>,
    pub message: Option<String>,
    pub sql_message_id: Option<i64>,
    pub sql_severity: Option<i64>,
    pub server: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlServerAgentJobDetail {
    pub status: SqlServerAgentStatus,
    pub reason: Option<String>,
    pub job_id: String,
    pub job_permissions: Option<AgentJobPermissions>,
    pub step_version: Option<i64>,
    pub start_step_id: Option<i64>,
    pub steps: Vec<SqlServerAgentJobStep>,
    pub steps_reason: Option<String>,
    pub schedules: Vec<SqlServerAgentJobSchedule>,
    pub schedules_reason: Option<String>,
    pub activity: Option<SqlServerAgentJob>,
    pub activity_reason: Option<String>,
    pub history: Vec<SqlServerAgentJobHistory>,
    pub history_truncated: bool,
    pub history_reason: Option<String>,
    pub metadata_reason: Option<String>,
}

// Omitted patch fields mean unchanged. Explicit null is not a patch value.
fn present<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

// Require named fields on the wire. A positional array has no property whitelist.
fn property_patch<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Option<JobPropertyChanges>, D::Error> {
    struct PatchVisitor;
    impl<'de> serde::de::Visitor<'de> for PatchVisitor {
        type Value = JobPropertyChanges;

        fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            formatter.write_str("an object containing changed job properties")
        }

        fn visit_map<A: serde::de::MapAccess<'de>>(self, fields: A) -> Result<Self::Value, A::Error> {
            JobPropertyChanges::deserialize(serde::de::value::MapAccessDeserializer::new(fields))
        }
    }
    deserializer.deserialize_map(PatchVisitor).map(Some)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct JobPropertyChanges {
    #[serde(default, deserialize_with = "present")]
    name: Option<String>,
    #[serde(default, deserialize_with = "present")]
    enabled: Option<bool>,
    #[serde(default, deserialize_with = "present")]
    description: Option<String>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum SqlServerAgentRequest {
    SaveJob {
        #[serde(default)]
        job_id: Option<String>,
        #[serde(default, deserialize_with = "present")]
        name: Option<String>,
        #[serde(default)]
        description: Option<String>,
        #[serde(default, deserialize_with = "present")]
        enabled: Option<bool>,
        #[serde(default)]
        update_properties: Option<bool>,
        #[serde(default, deserialize_with = "property_patch")]
        property_changes: Option<JobPropertyChanges>,
        #[serde(default)]
        step_plan: Option<StepPlan>,
        /// Legacy step lists are writable only during job creation.
        #[serde(default)]
        replace_steps: bool,
        #[serde(default)]
        steps: Vec<JobStepInput>,
        /// Replacing schedules updates private schedules, adds new ones and detaches the rest.
        #[serde(default)]
        replace_schedules: bool,
        #[serde(default)]
        schedules: Vec<JobScheduleInput>,
        #[serde(default)]
        schedule_changes: Option<Vec<ScheduleChange>>,
    },
    DeleteJob {
        job_id: String,
    },
    SetEnabled {
        job_id: String,
        enabled: bool,
    },
    StartJob {
        job_id: String,
        #[serde(default)]
        step_name: Option<String>,
    },
    StopJob {
        job_id: String,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StepPlan {
    expected_version: Option<i32>,
    start_step_id: i32,
    steps: Vec<StepPlanRow>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StepPlanRow {
    source_step_id: Option<i32>,
    #[serde(default, rename = "move")]
    moved: bool,
    definition: Option<StepDefinition>,
    on_success_action: i32,
    on_success_step_id: i32,
    on_fail_action: i32,
    on_fail_step_id: i32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StepDefinition {
    name: String,
    command: String,
    database: Option<String>,
    retry_attempts: i32,
    retry_interval: i32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct JobStepInput {
    name: String,
    #[serde(default = "tsql_subsystem")]
    subsystem: String,
    #[serde(default)]
    database: Option<String>,
    #[serde(default)]
    command: String,
    on_success_action: i32,
    on_success_step_id: i32,
    on_fail_action: i32,
    on_fail_step_id: i32,
    retry_attempts: i32,
    retry_interval: i32,
    #[serde(default)]
    proxy_name: Option<String>,
    #[serde(default)]
    output_file_name: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct JobScheduleInput {
    #[serde(default)]
    schedule_id: Option<i32>,
    name: String,
    enabled: bool,
    freq_type: i32,
    freq_interval: i32,
    freq_subday_type: i32,
    freq_subday_interval: i32,
    freq_relative_interval: i32,
    freq_recurrence_factor: i32,
    active_start_date: i32,
    active_start_time: i32,
    active_end_date: i32,
    active_end_time: i32,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum ScheduleChange {
    Create {
        schedule: JobScheduleInput,
    },
    Attach {
        schedule_id: i32,
        schedule_uid: String,
    },
    Detach {
        schedule_id: i32,
        schedule_uid: String,
    },
    Update {
        schedule_uid: String,
        original: JobScheduleInput,
        schedule: JobScheduleInput,
        expected_job_ids: Vec<String>,
    },
}

fn tsql_subsystem() -> String {
    "TSQL".to_string()
}

pub async fn sqlserver_agent_overview(state: &AppState, connection_id: &str) -> SqlServerAgentOverview {
    let mut overview = SqlServerAgentOverview {
        status: SqlServerAgentStatus::Error,
        reason: None,
        engine_edition: None,
        edition: None,
        product_version: None,
        service: SqlServerAgentServiceState::Unknown,
        can_create_jobs: None,
        jobs: Vec::new(),
        jobs_truncated: false,
        activity_reason: None,
        history_reason: None,
        schedules_reason: None,
    };

    if let Ok(results) = run(state, connection_id, SERVER_PROPERTIES_SQL, 1).await {
        if let Some(row) = first_row(&results, &["engine_edition"]) {
            overview.engine_edition = row.int("engine_edition");
            overview.edition = row.text("edition");
            overview.product_version = row.text("product_version");
        }
    }
    if overview.engine_edition.is_some_and(|edition| !agent_in_edition(edition)) {
        overview.status = SqlServerAgentStatus::Unsupported;
        overview.reason = Some("This SQL Server edition does not include SQL Server Agent.".to_string());
        return overview;
    }

    let role = permissions::read_role(state, connection_id).await;
    overview.can_create_jobs = role.map(permissions::AgentRole::can_create);
    if let Ok(results) = run(state, connection_id, SERVICE_SQL, 1).await {
        if let Some(row) = first_row(&results, &["status"]) {
            overview.service = match row.int("status") {
                Some(4) => SqlServerAgentServiceState::Running,
                Some(1) => SqlServerAgentServiceState::Stopped,
                _ => SqlServerAgentServiceState::Unknown,
            };
        }
    }
    let listed = if overview.service == SqlServerAgentServiceState::Stopped {
        run(state, connection_id, STOPPED_JOB_LIST_SQL, JOB_ROW_LIMIT).await
    } else {
        match run(state, connection_id, JOB_LIST_SQL, JOB_ROW_LIMIT).await {
            Err(error) if agent_not_running(&error) => {
                overview.service = SqlServerAgentServiceState::Stopped;
                run(state, connection_id, STOPPED_JOB_LIST_SQL, JOB_ROW_LIMIT).await
            }
            other => other,
        }
    };
    let results = match listed {
        Ok(results) => results,
        Err(error) => {
            overview.status = failure_status(&error);
            overview.reason = Some(error);
            return overview;
        }
    };
    let (mut jobs, truncated) = match decode_inventory(&results) {
        Ok(inventory) => inventory,
        Err(reason) => {
            overview.reason = Some(reason.into());
            return overview;
        }
    };
    overview.status = SqlServerAgentStatus::Available;
    overview.jobs_truncated = truncated;

    if !jobs.is_empty() {
        if overview.service == SqlServerAgentServiceState::Stopped {
            overview.history_reason = supplement_inventory(
                state,
                connection_id,
                &mut jobs,
                STOPPED_HISTORY_SQL,
                &["job_id", "last_run_date", "last_run_time", "last_run_outcome"],
                |job, row| {
                    job.last_run_date = row.int("last_run_date");
                    job.last_run_time = row.int("last_run_time");
                    job.last_run_outcome = row.int("last_run_outcome");
                },
            )
            .await
            .err();
            overview.schedules_reason = supplement_inventory(
                state,
                connection_id,
                &mut jobs,
                STOPPED_SCHEDULE_SQL,
                &["job_id", "next_run_date", "next_run_time"],
                |job, row| {
                    job.next_run_date = row.int("next_run_date");
                    job.next_run_time = row.int("next_run_time");
                },
            )
            .await
            .err();
        }
        overview.activity_reason = supplement_inventory(
            state,
            connection_id,
            &mut jobs,
            JOB_ACTIVITY_SQL,
            &["job_id", "last_executed_step_id"],
            merge_activity,
        )
        .await
        .err();
    }
    overview.jobs = jobs;
    overview
}

fn single_job_result<'a>(results: &'a [db::QueryResult], columns: &[&str]) -> Result<&'a db::QueryResult, String> {
    let mut sets = results.iter().filter(|set| !set.columns.is_empty());
    let result = sets
        .next()
        .filter(|set| has_columns(set, columns))
        .ok_or_else(|| "SQL Server Agent did not return the expected catalog columns.".to_owned())?;
    if sets.next().is_some() || result.rows.iter().any(|row| row.len() != result.columns.len()) {
        return Err("SQL Server Agent returned an incomplete or ambiguous catalog.".into());
    }
    Ok(result)
}

async fn supplement_inventory(
    state: &AppState,
    connection_id: &str,
    jobs: &mut [SqlServerAgentJob],
    sql: &str,
    columns: &[&str],
    merge: fn(&mut SqlServerAgentJob, &Row<'_>),
) -> Result<(), String> {
    let results = run(state, connection_id, sql, JOB_ROW_LIMIT).await?;
    let set = single_job_result(&results, columns)?;
    let indices: std::collections::HashMap<_, _> =
        jobs.iter().enumerate().map(|(i, job)| (job.job_id.to_ascii_lowercase(), i)).collect();
    let mut seen = std::collections::HashSet::new();
    for cells in &set.rows {
        let row = Row { columns: &set.columns, cells };
        let id = row.text("job_id").ok_or("SQL Server Agent returned an unidentified job.")?.to_ascii_lowercase();
        if !seen.insert(id.clone()) {
            return Err("SQL Server Agent returned duplicate job metadata.".into());
        }
        if let Some(&index) = indices.get(&id) {
            merge(&mut jobs[index], &row);
        }
    }
    if set.truncated || set.has_more {
        return Err("SQL Server Agent returned only part of the job metadata.".into());
    }
    Ok(())
}

async fn job_definition_rows<T>(
    state: &AppState,
    connection_id: &str,
    job_id: &str,
    procedure: &str,
    columns: &[&str],
    decode: fn(&Row<'_>) -> T,
) -> Result<Vec<T>, String> {
    let sql = format!("EXEC msdb.dbo.{procedure} @job_id = {job_id};");
    let results = run(state, connection_id, &sql, JOB_ROW_LIMIT).await?;
    decode_job_definition_rows(&results, procedure, columns, decode)
}

fn decode_job_definition_rows<T>(
    results: &[db::QueryResult],
    procedure: &str,
    columns: &[&str],
    decode: fn(&Row<'_>) -> T,
) -> Result<Vec<T>, String> {
    let result = results
        .iter()
        .find(|set| has_columns(set, columns))
        .ok_or_else(|| format!("{procedure} did not return the expected job metadata."))?;
    if result.truncated || result.has_more {
        return Err(format!("{procedure} returned an incomplete job definition."));
    }
    Ok(result.rows.iter().map(|cells| decode(&Row { columns: &result.columns, cells })).collect())
}

pub async fn sqlserver_agent_job_detail(
    state: &AppState,
    connection_id: &str,
    job_id: &str,
) -> SqlServerAgentJobDetail {
    let mut detail = SqlServerAgentJobDetail {
        status: SqlServerAgentStatus::Error,
        reason: None,
        job_id: job_id.trim().to_string(),
        job_permissions: None,
        step_version: None,
        start_step_id: None,
        steps: Vec::new(),
        steps_reason: None,
        schedules: Vec::new(),
        schedules_reason: None,
        activity: None,
        activity_reason: None,
        history: Vec::new(),
        history_truncated: false,
        history_reason: None,
        metadata_reason: None,
    };
    let Ok(job_id) = canonical_job_id(job_id) else {
        detail.reason = Some("Invalid SQL Server Agent job id.".to_string());
        return detail;
    };

    // Snapshot the version before reading steps so concurrent definition edits invalidate the save.
    if let Some(access) = permissions::read_job(state, connection_id, &detail.job_id, &job_id).await {
        if access.permissions.can_edit && permissions::readable_step_snapshot(state, connection_id).await {
            detail.step_version = access.version;
        }
        detail.start_step_id = access.start_step;
        detail.job_permissions = Some(access.permissions);
    }
    // The legacy driver exposes a single result set per call.
    match job_definition_rows(state, connection_id, &job_id, "sp_help_jobstep", &["step_id", "command"], decode_step)
        .await
    {
        Ok(steps) => detail.steps = steps,
        Err(error) => {
            detail.step_version = None;
            detail.steps_reason = Some(error);
        }
    }
    match job_definition_rows(
        state,
        connection_id,
        &job_id,
        "sp_help_jobschedule",
        &["schedule_id", "freq_type"],
        decode_schedule,
    )
    .await
    {
        Ok(schedules) => detail.schedules = schedules,
        Err(error) => detail.schedules_reason = Some(error),
    }
    detail.reason = detail.steps_reason.clone().or_else(|| detail.schedules_reason.clone());
    detail.status = detail.reason.as_deref().map(failure_status).unwrap_or(SqlServerAgentStatus::Available);

    let extras = format!(
        "SELECT s.step_id, p.name AS proxy_name FROM msdb.dbo.sysjobsteps AS s \
         JOIN msdb.dbo.sysproxies AS p ON p.proxy_id = s.proxy_id WHERE s.job_id = {job_id};"
    );
    match run(state, connection_id, &extras, JOB_ROW_LIMIT).await {
        Ok(results) => {
            for result in results.iter().filter(|result| has_columns(result, &["step_id", "proxy_name"])) {
                for cells in &result.rows {
                    let row = Row { columns: &result.columns, cells };
                    let (Some(step_id), Some(proxy_name)) = (row.int("step_id"), row.text("proxy_name")) else {
                        continue;
                    };
                    if let Some(step) = detail.steps.iter_mut().find(|step| step.step_id == step_id) {
                        step.proxy_name = Some(proxy_name);
                    }
                }
            }
        }
        Err(error) => detail.metadata_reason = Some(error),
    }

    let activity = format!("EXEC msdb.dbo.sp_help_jobactivity @job_id = {job_id};");
    match run(state, connection_id, &activity, 1)
        .await
        .and_then(|results| decode_job_activity(&results, &detail.job_id))
    {
        Ok(activity) => detail.activity = activity,
        Err(error) => detail.activity_reason = Some(error),
    }

    let history = format!("EXEC msdb.dbo.sp_help_jobhistory @job_id = {job_id}, @mode = N'FULL';");
    match run(state, connection_id, &history, HISTORY_ROW_LIMIT)
        .await
        .and_then(|results| decode_job_history(&results, &detail.job_id))
    {
        Ok((history, truncated)) => {
            detail.history = history;
            detail.history_truncated = truncated;
        }
        Err(error) => detail.history_reason = Some(error),
    }

    detail
}

pub async fn apply_sqlserver_agent(
    state: &AppState,
    connection_id: &str,
    request: SqlServerAgentRequest,
) -> SqlServerAgentOutcome {
    match apply_batch(state, connection_id, &request).await {
        Ok(outcome) => outcome,
        Err(reason) => SqlServerAgentOutcome::Rejected { reason },
    }
}

async fn apply_batch(
    state: &AppState,
    connection_id: &str,
    request: &SqlServerAgentRequest,
) -> Result<SqlServerAgentOutcome, String> {
    let check_connection = || async {
        let configs = state.configs.read().await;
        let config = configs.get(connection_id).ok_or("Connection config not found")?;
        if config.read_only {
            return Err("SQL Server Agent changes are not allowed on a read-only connection.");
        }
        if config.db_type != DatabaseType::SqlServer || sqlserver_uses_legacy_driver(config) {
            return Err(
                "SQL Server Agent changes require the native SQL Server driver; legacy drivers are unsupported.",
            );
        }
        Ok(config.clone())
    };
    let original_config = check_connection().await?;
    let sql = wrap(&build_statements(request)?);
    let session_id = task_client_session_id("sqlserver-agent", &uuid::Uuid::new_v4().to_string());
    let _cleanup = state
        .workload_session_pool_cleanup_guard(connection_id, Some("master"), &session_id)
        .await
        .ok_or("Could not reserve a dedicated SQL Server session.")?;
    let key = state
        .get_or_create_sqlserver_security_pool(
            connection_id,
            &session_id,
            db::sqlserver::SqlServerSession::Configured(None),
        )
        .await?;
    let result = async {
        let client = match state.pool_handle(&key).await {
            Some(PoolKind::SqlServer(client)) => client,
            _ => return Err("A native SQL Server session is unavailable.".to_string()),
        };
        let mut client = client.lock().await;
        tokio::time::timeout(BATCH_TIMEOUT, permissions::check_write(&mut client, request))
            .await
            .map_err(|_| "Timed out reading SQL Server Agent permissions before submitting the change.".to_owned())??;
        let current_config = check_connection().await?;
        if !connection_configs_session_credentials_compatible(&original_config, &current_config) {
            return Err("The SQL Server connection changed; reopen the job before applying changes.".into());
        }
        let outcome = match tokio::time::timeout(
            BATCH_TIMEOUT,
            db::sqlserver::execute_simple_batch_with_max_rows(&mut client, &sql, Some(1_000)),
        )
        .await
        {
            Ok(Ok(results)) => decode_outcome(&results),
            _ => SqlServerAgentOutcome::Unknown,
        };
        Ok(outcome)
    }
    .await;
    state.detach_pool_by_key(&key, false).await;
    result
}

fn checked_exec(sql: &mut String, call: std::fmt::Arguments<'_>) {
    writeln!(sql, "EXEC @dbx_rc = msdb.dbo.{call};").unwrap();
    sql.push_str("IF @dbx_rc <> 0 RAISERROR(N'SQL Server Agent procedure failed.', 16, 1);\n");
}

fn build_statements(request: &SqlServerAgentRequest) -> Result<String, String> {
    let mut sql = String::from("DECLARE @dbx_rc int;\n");
    match request {
        SqlServerAgentRequest::SaveJob {
            job_id,
            name,
            description,
            enabled,
            update_properties,
            property_changes,
            step_plan,
            replace_steps,
            steps,
            replace_schedules,
            schedules,
            schedule_changes,
        } => {
            if schedule_changes.is_some() && (*replace_schedules || !schedules.is_empty()) {
                return Err("Schedule changes cannot be combined with schedule replacement.".into());
            }
            let changes = schedule_changes.as_deref().unwrap_or_default();
            sql.push_str("BEGIN TRANSACTION;\n");
            let (name, enabled, description) = if let Some(patch) = property_changes {
                if job_id.is_none()
                    || update_properties.is_some()
                    || name.is_some()
                    || enabled.is_some()
                    || description.is_some()
                {
                    return Err(
                        "Property changes require an existing job and cannot be combined with legacy properties."
                            .into(),
                    );
                }
                (patch.name.as_deref(), patch.enabled, patch.description.as_deref())
            } else {
                if name.is_none() || enabled.is_none() {
                    return Err("A job name and enabled state are required.".into());
                }
                (name.as_deref(), *enabled, description.as_deref())
            };
            let mut properties = Vec::new();
            if let Some(name) = name {
                let name = name.trim();
                if name.is_empty() {
                    return Err("A job name is required.".into());
                }
                let parameter = if job_id.is_none() { "@job_name" } else { "@new_name" };
                properties.push(format!("{parameter} = {}", name_literal(name, 128)?));
            }
            if let Some(enabled) = enabled {
                properties.push(format!("@enabled = {}", i32::from(enabled)));
            }
            if let Some(description) = description {
                properties.push(format!("@description = {}", literal(description, 512)?));
            } else if property_changes.is_none() {
                properties.push("@description = NULL".into());
            }
            let properties = properties.join(", ");
            if step_plan.is_some() && (*replace_steps || !steps.is_empty()) {
                return Err("A step plan cannot be combined with legacy steps.".into());
            }
            if job_id.is_some() && *replace_steps {
                return Err("Editing existing steps requires a versioned step plan.".into());
            }
            if let Some(plan) = step_plan {
                validate_plan(plan, job_id.is_none())?;
            } else if job_id.is_none() {
                validate_steps(steps)?;
            }
            if job_id.is_none() || *replace_schedules {
                let mut ids = std::collections::HashSet::new();
                for schedule in schedules {
                    if let Some(id) = schedule.schedule_id {
                        if job_id.is_none() || id <= 0 || !ids.insert(id) {
                            return Err("Invalid or repeated schedule id.".into());
                        }
                    }
                    validate_schedule(schedule)?;
                }
            }
            match job_id {
                None => {
                    writeln!(sql, "DECLARE @dbx_job_id uniqueidentifier;").unwrap();
                    checked_exec(&mut sql, format_args!("sp_add_job {properties}, @job_id = @dbx_job_id OUTPUT"));
                    for (index, step) in steps.iter().enumerate() {
                        append_step(&mut sql, "@dbx_job_id", index + 1, step)?;
                    }
                    for (index, step) in steps.iter().enumerate() {
                        append_flow(
                            &mut sql,
                            "@dbx_job_id",
                            index + 1,
                            step.on_success_action,
                            step.on_success_step_id,
                            step.on_fail_action,
                            step.on_fail_step_id,
                        );
                    }
                    if let Some(plan) = step_plan {
                        append_plan(&mut sql, "@dbx_job_id", plan)?;
                    }
                    for schedule in schedules {
                        append_schedule(&mut sql, "@dbx_job_id", None, schedule)?;
                    }
                    append_changes(&mut sql, "@dbx_job_id", true, changes)?;
                    checked_exec(
                        &mut sql,
                        format_args!("sp_add_jobserver @job_id = @dbx_job_id, @server_name = N'(local)'"),
                    );
                }
                Some(job_id) => {
                    let job_id = canonical_job_id(job_id)?;
                    if let Some(plan) = step_plan {
                        snapshot_steps(&mut sql, &job_id, plan);
                    }
                    if update_properties.unwrap_or(true) && !properties.is_empty() {
                        checked_exec(&mut sql, format_args!("sp_update_job @job_id = {job_id}, {properties}"));
                    }
                    if let Some(plan) = step_plan {
                        append_plan(&mut sql, &job_id, plan)?;
                    }
                    if *replace_schedules {
                        let kept: Vec<String> = schedules
                            .iter()
                            .filter_map(|schedule| schedule.schedule_id)
                            .map(|id| id.to_string())
                            .collect();
                        let kept = if kept.is_empty() { "SELECT 1 WHERE 1 = 0".to_string() } else { kept.join(", ") };
                        writeln!(sql, "DECLARE @dbx_schedule_id int;").unwrap();
                        writeln!(
                            sql,
                            "WHILE EXISTS (SELECT 1 FROM msdb.dbo.sysjobschedules WHERE job_id = {job_id} AND schedule_id NOT IN ({kept}))"
                        )
                        .unwrap();
                        writeln!(sql, "BEGIN").unwrap();
                        writeln!(
                            sql,
                            "  SELECT TOP (1) @dbx_schedule_id = schedule_id FROM msdb.dbo.sysjobschedules WHERE job_id = {job_id} AND schedule_id NOT IN ({kept});"
                        )
                        .unwrap();
                        checked_exec(&mut sql, format_args!("sp_detach_schedule @job_id = {job_id}, @schedule_id = @dbx_schedule_id, @delete_unused_schedule = 0"));
                        writeln!(sql, "END").unwrap();
                        for schedule in schedules {
                            append_schedule(&mut sql, &job_id, schedule.schedule_id, schedule)?;
                        }
                    }
                    append_changes(&mut sql, &job_id, false, changes)?;
                }
            }
            sql.push_str("COMMIT TRANSACTION;\n");
        }
        SqlServerAgentRequest::DeleteJob { job_id } => {
            let job_id = canonical_job_id(job_id)?;
            checked_exec(&mut sql, format_args!("sp_delete_job @job_id = {job_id}, @delete_unused_schedule = 1"));
        }
        SqlServerAgentRequest::SetEnabled { job_id, enabled } => {
            let job_id = canonical_job_id(job_id)?;
            checked_exec(
                &mut sql,
                format_args!("sp_update_job @job_id = {job_id}, @enabled = {}", i32::from(*enabled)),
            );
        }
        SqlServerAgentRequest::StartJob { job_id, step_name } => {
            let job_id = canonical_job_id(job_id)?;
            match step_name.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
                Some(step) => checked_exec(
                    &mut sql,
                    format_args!("sp_start_job @job_id = {job_id}, @step_name = {}", name_literal(step, 128)?),
                ),
                None => checked_exec(&mut sql, format_args!("sp_start_job @job_id = {job_id}")),
            }
        }
        SqlServerAgentRequest::StopJob { job_id } => {
            let job_id = canonical_job_id(job_id)?;
            checked_exec(&mut sql, format_args!("sp_stop_job @job_id = {job_id}"));
        }
    }
    Ok(sql)
}

fn validate_flow(position: usize, count: usize, action: i32, target: i32) -> Result<(), String> {
    let valid = match action {
        1 | 2 => target == 0,
        3 => target == 0 && position < count,
        4 => target > 0 && target as usize <= count,
        _ => false,
    };
    valid.then_some(()).ok_or_else(|| "Invalid Agent action or final target step.".into())
}

fn validate_plan(plan: &StepPlan, new_job: bool) -> Result<(), String> {
    if (new_job && plan.expected_version.is_some()) || (!new_job && !plan.expected_version.is_some_and(|v| v >= 0)) {
        return Err("DBX_STEPS_CHANGED: Invalid or missing job version.".into());
    }
    let count = plan.steps.len();
    if plan.start_step_id <= 0 || plan.start_step_id as usize > count {
        return Err("The start step must exist in the final plan.".into());
    }
    let mut seen = std::collections::HashSet::new();
    let mut stationary = 0;
    for (index, row) in plan.steps.iter().enumerate() {
        if let Some(id) = row.source_step_id {
            if new_job || id <= 0 || !seen.insert(id) || (!row.moved && id <= stationary) {
                return Err("Invalid, repeated or reordered stationary source step.".into());
            }
            if !row.moved {
                stationary = id;
            }
        } else if row.moved || row.definition.is_none() {
            return Err("A new step needs a TSQL definition and cannot be moved.".into());
        }
        if let Some(d) = &row.definition {
            if d.name.trim().is_empty() || d.retry_attempts < 0 || d.retry_interval < 0 {
                return Err("Invalid step name or retry settings.".into());
            }
        }
        validate_flow(index + 1, count, row.on_success_action, row.on_success_step_id)?;
        validate_flow(index + 1, count, row.on_fail_action, row.on_fail_step_id)?;
    }
    Ok(())
}

// Both locks live until the outer save commits. Classify originals by the server's
// subsystem, never by a client label. The snapshot survives Agent's resequencing.
fn snapshot_steps(sql: &mut String, job: &str, plan: &StepPlan) {
    let version = plan.expected_version.expect("validated existing plan");
    writeln!(sql, "IF NOT EXISTS (SELECT 1 FROM msdb.dbo.sysjobs WITH (UPDLOCK, HOLDLOCK) WHERE job_id = {job} AND version_number = {version}) RAISERROR(N'DBX_STEPS_CHANGED: Reload the job before editing steps.', 16, 1);").unwrap();
    writeln!(sql, "SELECT step_id, step_uid, subsystem, step_name, CONVERT(nvarchar(max), command) AS command, database_name, database_user_name, flags, output_file_name, retry_attempts, retry_interval, proxy_id, cmdexec_success_code,
        CASE WHEN DATALENGTH(server) > 0 OR DATALENGTH(additional_parameters) > 0 OR ISNULL(os_run_priority, 0) <> 0 OR ISNULL(last_run_date, 0) <> 0 THEN 1 ELSE 0 END AS not_movable
        INTO #dbx_original FROM msdb.dbo.sysjobsteps WITH (UPDLOCK, HOLDLOCK) WHERE job_id = {job};").unwrap();
    sql.push_str("DECLARE @sources TABLE (id int PRIMARY KEY, moved bit, edited bit);\n");
    for row in &plan.steps {
        if let Some(id) = row.source_step_id {
            writeln!(
                sql,
                "INSERT INTO @sources VALUES ({id}, {}, {});",
                i32::from(row.moved),
                i32::from(row.definition.is_some())
            )
            .unwrap();
        }
    }
    sql.push_str("IF EXISTS (SELECT 1 FROM @sources s LEFT JOIN #dbx_original o ON o.step_id = s.id WHERE o.step_id IS NULL) RAISERROR(N'DBX_STEPS_CHANGED: A source step no longer exists.', 16, 1);
IF EXISTS (SELECT 1 FROM #dbx_original o LEFT JOIN @sources s ON s.id = o.step_id WHERE o.subsystem <> N'TSQL' AND (s.id IS NULL OR s.moved = 1 OR s.edited = 1)) RAISERROR(N'Non-TSQL steps cannot be removed, moved or redefined.', 16, 1);\n");
    if plan.steps.iter().any(|row| row.moved) {
        sql.push_str("IF EXISTS (SELECT 1 FROM #dbx_original o JOIN @sources s ON s.id = o.step_id WHERE s.moved = 1 AND (o.not_movable = 1 OR EXISTS (SELECT 1 FROM msdb.dbo.sysjobstepslogs l WITH (UPDLOCK, HOLDLOCK) WHERE l.step_uid = o.step_uid))) RAISERROR(N'Cannot move a step with attached logs, run state or reserved settings.', 16, 1);
DECLARE @n sysname, @c nvarchar(max), @db sysname, @usr sysname, @flags int, @output nvarchar(200), @tries int, @interval int, @proxy int, @code int;\n");
    }
}

fn append_plan(sql: &mut String, job: &str, plan: &StepPlan) -> Result<(), String> {
    if plan.expected_version.is_some() {
        // Descending deletes leave the next original ordinal valid.
        sql.push_str("DECLARE @remove int; SELECT @remove = MAX(o.step_id) FROM #dbx_original o LEFT JOIN @sources s ON s.id = o.step_id WHERE s.id IS NULL OR s.moved = 1;\nWHILE @remove IS NOT NULL BEGIN\n");
        checked_exec(sql, format_args!("sp_delete_jobstep @job_id = {job}, @step_id = @remove"));
        sql.push_str("SELECT @remove = MAX(o.step_id) FROM #dbx_original o LEFT JOIN @sources s ON s.id = o.step_id WHERE o.step_id < @remove AND (s.id IS NULL OR s.moved = 1);\nEND;\n");
    }
    for (index, row) in plan.steps.iter().enumerate() {
        let id = index + 1;
        let base = format!("@job_id = {job}, @step_id = {id}");
        let definition = row
            .definition
            .as_ref()
            .map(|d| -> Result<_, String> {
                Ok(format!(
                    "@step_name = {}, @command = {}, @database_name = {}, @retry_attempts = {}, @retry_interval = {}",
                    name_literal(d.name.trim(), 128)?,
                    literal(&d.command, 4_000)?,
                    name_literal(d.database.as_deref().filter(|v| !v.is_empty()).unwrap_or("master"), 128)?,
                    d.retry_attempts,
                    d.retry_interval
                ))
            })
            .transpose()?;
        if row.moved {
            let source = row.source_step_id.expect("validated move");
            writeln!(sql, "SELECT @n = step_name, @c = command, @db = database_name, @usr = database_user_name, @flags = flags, @output = output_file_name, @tries = retry_attempts, @interval = retry_interval, @proxy = proxy_id, @code = cmdexec_success_code FROM #dbx_original WHERE step_id = {source};").unwrap();
            let fields = definition.as_deref().unwrap_or("@step_name = @n, @command = @c, @database_name = @db, @retry_attempts = @tries, @retry_interval = @interval");
            checked_exec(sql, format_args!("sp_add_jobstep {base}, @subsystem = N'TSQL', {fields}, @database_user_name = @usr, @flags = @flags, @output_file_name = @output, @proxy_id = @proxy, @cmdexec_success_code = @code"));
        } else if let Some(fields) = definition {
            if row.source_step_id.is_none() {
                checked_exec(sql, format_args!("sp_add_jobstep {base}, @subsystem = N'TSQL', {fields}"));
            } else {
                checked_exec(sql, format_args!("sp_update_jobstep {base}, {fields}"));
            }
        }
    }
    for (index, row) in plan.steps.iter().enumerate() {
        append_flow(
            sql,
            job,
            index + 1,
            row.on_success_action,
            row.on_success_step_id,
            row.on_fail_action,
            row.on_fail_step_id,
        );
    }
    checked_exec(sql, format_args!("sp_update_job @job_id = {job}, @start_step_id = {}", plan.start_step_id));
    Ok(())
}

fn append_flow(sql: &mut String, job: &str, id: usize, success: i32, success_id: i32, failure: i32, failure_id: i32) {
    checked_exec(sql, format_args!("sp_update_jobstep @job_id = {job}, @step_id = {id}, @on_success_action = {success}, @on_success_step_id = {success_id}, @on_fail_action = {failure}, @on_fail_step_id = {failure_id}"));
}

fn append_step(sql: &mut String, job: &str, step_id: usize, step: &JobStepInput) -> Result<(), String> {
    let mut params = vec![
        format!("@job_id = {job}"),
        format!("@step_id = {step_id}"),
        format!("@step_name = {}", name_literal(step.name.trim(), 128)?),
        "@subsystem = N'TSQL'".to_string(),
        format!("@command = {}", literal(&step.command, 4_000)?),
        format!("@retry_attempts = {}", step.retry_attempts),
        format!("@retry_interval = {}", step.retry_interval),
    ];
    if let Some(database) = step.database.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        params.push(format!("@database_name = {}", name_literal(database, 128)?));
    }
    if let Some(proxy) = step.proxy_name.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        params.push(format!("@proxy_name = {}", name_literal(proxy, 128)?));
    }
    if let Some(output) = step.output_file_name.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        params.push(format!("@output_file_name = {}", literal(output, 200)?));
    }
    checked_exec(sql, format_args!("sp_add_jobstep {}", params.join(", ")));
    Ok(())
}

fn append_schedule(
    sql: &mut String,
    job: &str,
    schedule_id: Option<i32>,
    schedule: &JobScheduleInput,
) -> Result<(), String> {
    let procedure = if schedule_id.is_some() { "sp_update_jobschedule" } else { "sp_add_jobschedule" };
    let mut params = vec![format!("@job_id = {job}")];
    if let Some(schedule_id) = schedule_id {
        writeln!(
            sql,
            "IF NOT EXISTS (SELECT 1 FROM msdb.dbo.sysjobschedules WHERE job_id = {job} AND schedule_id = {schedule_id}) RAISERROR(N'The schedule is not attached to this job.', 16, 1);"
        )
        .unwrap();
        writeln!(
            sql,
            "IF (SELECT COUNT(*) FROM msdb.dbo.sysjobschedules WITH (UPDLOCK, HOLDLOCK) WHERE schedule_id = {schedule_id}) > 1 RAISERROR(N'A schedule shared with other jobs cannot be edited from one job.', 16, 1);"
        )
        .unwrap();
        params.push(format!("@schedule_id = {schedule_id}"));
    }
    params.push(format!("@name = {}", name_literal(schedule.name.trim(), 128)?));
    params.extend(schedule_fields(schedule).map(|(key, value)| format!("@{key} = {value}")));
    checked_exec(sql, format_args!("{procedure} {}", params.join(", ")));
    Ok(())
}

fn schedule_fields(s: &JobScheduleInput) -> [(&'static str, i32); 11] {
    [
        ("enabled", i32::from(s.enabled)),
        ("freq_type", s.freq_type),
        ("freq_interval", s.freq_interval),
        ("freq_subday_type", s.freq_subday_type),
        ("freq_subday_interval", s.freq_subday_interval),
        ("freq_relative_interval", s.freq_relative_interval),
        ("freq_recurrence_factor", s.freq_recurrence_factor),
        ("active_start_date", s.active_start_date),
        ("active_start_time", s.active_start_time),
        ("active_end_date", s.active_end_date),
        ("active_end_time", s.active_end_time),
    ]
}

fn append_changes(sql: &mut String, job: &str, new_job: bool, changes: &[ScheduleChange]) -> Result<(), String> {
    let mut ids = std::collections::HashSet::new();
    let mut uids = std::collections::HashSet::new();
    for change in changes {
        let (id, uid) = match change {
            ScheduleChange::Create { schedule } => {
                if schedule.schedule_id.is_some() {
                    return Err("A new schedule cannot have an id.".into());
                }
                validate_schedule(schedule)?;
                append_schedule(sql, job, None, schedule)?;
                continue;
            }
            ScheduleChange::Attach { schedule_id, schedule_uid }
            | ScheduleChange::Detach { schedule_id, schedule_uid } => (*schedule_id, schedule_uid),
            ScheduleChange::Update { original, schedule, schedule_uid, .. } => {
                let id = original.schedule_id.ok_or("A schedule update requires an existing id.")?;
                if schedule.schedule_id != Some(id) {
                    return Err("The schedule id cannot change.".into());
                }
                (id, schedule_uid)
            }
        };
        let uid = canonical_job_id(uid).map_err(|_| "Invalid schedule UID.")?;
        if id <= 0 || !ids.insert(id) || !uids.insert(uid.clone()) {
            return Err("Invalid or repeated schedule reference.".into());
        }
        let attach = matches!(change, ScheduleChange::Attach { .. });
        if new_job && !attach {
            return Err("Save the job before updating or detaching its schedules.".into());
        }
        let mut target = format!("schedule_id = {id} AND schedule_uid = {uid}");
        if let ScheduleChange::Update { original, .. } = change {
            validate_schedule(original)?;
            let name = name_literal(&original.name, 128)?;
            write!(target, " AND CONVERT(varbinary(256), name) = CONVERT(varbinary(256), {name}) AND DATALENGTH(name) = DATALENGTH({name})").unwrap();
            for (key, value) in schedule_fields(original) {
                write!(target, " AND {key} = {value}").unwrap();
            }
        }
        writeln!(sql, "IF NOT EXISTS (SELECT 1 FROM msdb.dbo.sysschedules WITH (UPDLOCK, HOLDLOCK) WHERE {target}) RAISERROR(N'DBX_SCHEDULE_CHANGED: Schedule changed or disappeared.', 16, 1);").unwrap();
        let members = format!("FROM msdb.dbo.sysjobschedules WITH (UPDLOCK, HOLDLOCK) WHERE schedule_id = {id}");
        let exists = if attach { "EXISTS" } else { "NOT EXISTS" };
        writeln!(sql, "IF {exists} (SELECT 1 {members} AND job_id = {job}) RAISERROR(N'DBX_SCHEDULE_CHANGED: The schedule attachment changed.', 16, 1);").unwrap();
        match change {
            ScheduleChange::Attach { .. } => {
                checked_exec(sql, format_args!("sp_attach_schedule @job_id = {job}, @schedule_id = {id}"))
            }
            ScheduleChange::Detach { .. } => checked_exec(
                sql,
                format_args!("sp_detach_schedule @job_id = {job}, @schedule_id = {id}, @delete_unused_schedule = 0"),
            ),
            ScheduleChange::Update { schedule, expected_job_ids, .. } => {
                validate_schedule(schedule)?;
                let mut expected = std::collections::BTreeSet::new();
                for member in expected_job_ids {
                    if !expected.insert(canonical_job_id(member)?) {
                        return Err("Repeated job in confirmed schedule membership.".into());
                    }
                }
                if !expected.contains(job) {
                    return Err("Confirmed schedule membership must include the edited job.".into());
                }
                let count = expected.len();
                let list = expected.into_iter().collect::<Vec<_>>().join(", ");
                writeln!(sql, "IF (SELECT COUNT_BIG(*) {members}) <> {count} OR EXISTS (SELECT 1 {members} AND job_id NOT IN ({list})) RAISERROR(N'DBX_SCHEDULE_CHANGED: The jobs using this schedule changed.', 16, 1);").unwrap();
                let name = name_literal(&schedule.name, 128)?;
                let fields = schedule_fields(schedule).map(|(key, value)| format!("@{key} = {value}")).join(", ");
                checked_exec(sql, format_args!("sp_update_schedule @schedule_id = {id}, @new_name = {name}, {fields}"));
            }
            ScheduleChange::Create { .. } => unreachable!(),
        }
    }
    Ok(())
}

fn validate_steps(steps: &[JobStepInput]) -> Result<(), String> {
    for (index, step) in steps.iter().enumerate() {
        if step.name.trim().is_empty() {
            return Err("Every job step needs a name.".to_string());
        }
        if !step.subsystem.trim().eq_ignore_ascii_case("TSQL") {
            return Err("Only new TSQL steps are supported.".into());
        }
        if step.retry_attempts < 0 || step.retry_interval < 0 {
            return Err("Retry attempts and intervals cannot be negative.".to_string());
        }
        validate_flow(index + 1, steps.len(), step.on_success_action, step.on_success_step_id)?;
        validate_flow(index + 1, steps.len(), step.on_fail_action, step.on_fail_step_id)?;
    }
    Ok(())
}

fn validate_schedule(s: &JobScheduleInput) -> Result<(), String> {
    if s.name.trim().is_empty() {
        return Err("Every schedule needs a name.".into());
    }
    name_literal(&s.name, 128)?;
    let interval_ok = match s.freq_type {
        1 | 64 | 128 => s.freq_interval >= 0,
        4 => s.freq_interval > 0,
        8 => (1..=127).contains(&s.freq_interval),
        16 => (1..=31).contains(&s.freq_interval),
        32 => (1..=10).contains(&s.freq_interval) && matches!(s.freq_relative_interval, 1 | 2 | 4 | 8 | 16),
        _ => false,
    };
    if !interval_ok
        || !matches!(s.freq_relative_interval, 0 | 1 | 2 | 4 | 8 | 16)
        || s.freq_recurrence_factor < 0
        || (matches!(s.freq_type, 8 | 16 | 32) && s.freq_recurrence_factor == 0)
    {
        return Err("Invalid schedule frequency or recurrence interval.".into());
    }
    let subday_ok = match s.freq_subday_type {
        0 => matches!(s.freq_type, 1 | 64 | 128) && s.freq_subday_interval >= 0,
        1 => s.freq_subday_interval >= 0,
        2 => s.freq_subday_interval >= 10,
        4 | 8 => s.freq_subday_interval > 0,
        _ => false,
    };
    if !subday_ok {
        return Err("Invalid schedule subday frequency or interval.".into());
    }
    let valid_date = |d: i32| {
        (19_900_101..=99_991_231).contains(&d)
            && chrono::NaiveDate::from_ymd_opt(d / 10000, (d / 100 % 100) as u32, (d % 100) as u32).is_some()
    };
    let valid_time = |t: i32| (0..=235959).contains(&t) && t / 100 % 100 < 60 && t % 100 < 60;
    if !valid_date(s.active_start_date)
        || !valid_date(s.active_end_date)
        || s.active_end_date < s.active_start_date
        || !valid_time(s.active_start_time)
        || !valid_time(s.active_end_time)
        || (matches!(s.freq_subday_type, 2 | 4 | 8) && s.active_end_time <= s.active_start_time)
    {
        return Err("Invalid schedule date or time window.".into());
    }
    Ok(())
}

/// The inner batch runs in msdb with its own scope, so a failure reports the server's own error
/// number and message instead of a client-side guess.
fn wrap(statements: &str) -> String {
    let inner = format!("N'{}'", statements.replace('\'', "''"));
    format!(
        "IF @@TRANCOUNT <> 0 BEGIN SELECT 51020 AS dbx_security_result; RETURN; END;\n\
         SET IMPLICIT_TRANSACTIONS OFF;\nSET XACT_ABORT ON;\nSET NOCOUNT ON;\nUSE [msdb];\n\
         IF ISNULL(DB_ID(), 0) <> 4 BEGIN SELECT 51028 AS dbx_security_result; RETURN; END;\n\
         DECLARE @dbx_security_result int, @dbx_security_message nvarchar(2048);\nSET @dbx_security_result = 0;\n\
         BEGIN TRY\nEXEC sys.sp_executesql {inner};\nEND TRY\n\
         BEGIN CATCH\nSET @dbx_security_result = ERROR_NUMBER();\nSET @dbx_security_message = ERROR_MESSAGE();\nIF XACT_STATE() <> 0 ROLLBACK TRANSACTION;\nEND CATCH;\n\
         SELECT @dbx_security_result AS dbx_security_result, @dbx_security_message AS dbx_security_message;"
    )
}

fn decode_outcome(results: &[db::QueryResult]) -> SqlServerAgentOutcome {
    let mut sets = results.iter().filter(|set| !set.columns.is_empty());
    let Some(result) = sets.next_back() else { return SqlServerAgentOutcome::Unknown };
    if result.truncated
        || result.has_more
        || !has_columns(result, &["dbx_security_result"])
        || sets.any(|set| has_columns(set, &["dbx_security_result"]))
    {
        return SqlServerAgentOutcome::Unknown;
    }
    let [cells] = result.rows.as_slice() else { return SqlServerAgentOutcome::Unknown };
    if cells.len() != result.columns.len() {
        return SqlServerAgentOutcome::Unknown;
    }
    let row = Row { columns: &result.columns, cells };
    let code = row.cell("dbx_security_result").and_then(Value::as_u64).and_then(|value| u32::try_from(value).ok());
    match code {
        Some(0)
            if result.columns.len() == 2
                && has_columns(result, &["dbx_security_message"])
                && row.cell("dbx_security_message").is_none() =>
        {
            SqlServerAgentOutcome::Applied
        }
        Some(code) if code > 0 => {
            SqlServerAgentOutcome::ServerError { code, message: row.text("dbx_security_message") }
        }
        _ => SqlServerAgentOutcome::Unknown,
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
            .map_err(|_| "The SQL Server Agent request timed out.".to_string())?
        }
        PoolKind::Agent(client) => {
            let config = state.configs.read().await.get(connection_id).cloned();
            let mut client = client.lock().await;
            let params = agent_execute_query_params(
                sql,
                Some("msdb"),
                None,
                QueryExecutionOptions { max_rows: Some(limit), ..Default::default() },
            );
            let result = tokio::time::timeout(
                BATCH_TIMEOUT,
                client.execute_query_with_timeout::<db::QueryResult>(params, agent_metadata_timeout(config.as_ref())),
            )
            .await
            .map_err(|_| "The SQL Server Agent request timed out.".to_string())?
            .map_err(|error| error.to_string())?;
            Ok(vec![result])
        }
        _ => Err("SQL Server Agent inventory requires a SQL Server connection.".to_string()),
    }
}

fn canonical_job_id(job_id: &str) -> Result<String, String> {
    let job_id = uuid::Uuid::parse_str(job_id.trim()).map_err(|_| "Invalid SQL Server Agent job id.".to_string())?;
    Ok(format!("N'{}'", job_id.hyphenated()))
}

fn literal(value: &str, max_units: usize) -> Result<String, String> {
    if value.contains('\0') || value.encode_utf16().count() > max_units {
        return Err("Invalid value for the SQL Server Agent job definition.".to_string());
    }
    Ok(format!("N'{}'", value.replace('\'', "''")))
}

/// Names, databases and subsystems stay printable; commands and descriptions may span lines.
fn name_literal(value: &str, max_units: usize) -> Result<String, String> {
    if value.chars().any(char::is_control) {
        return Err("Invalid name for the SQL Server Agent job definition.".to_string());
    }
    literal(value, max_units)
}

fn agent_in_edition(engine_edition: i64) -> bool {
    matches!(engine_edition, 1 | 2 | 3 | 8)
}

fn agent_not_running(error: &str) -> bool {
    let text = error.to_ascii_lowercase();
    text.contains("not currently running")
        || text.contains("agent is not running")
        || ((text.contains("agent") || text.contains("代理"))
            && (text.contains("未运行") || text.contains("未執行") || text.contains("未運行")))
}

fn failure_status(error: &str) -> SqlServerAgentStatus {
    let lower = error.to_ascii_lowercase();
    if lower.contains("permission was denied") || lower.contains("execute permission") {
        SqlServerAgentStatus::Denied
    } else if lower.contains("invalid object name") || lower.contains("could not find stored procedure") {
        SqlServerAgentStatus::Unsupported
    } else {
        SqlServerAgentStatus::Error
    }
}

fn has_columns(result: &db::QueryResult, columns: &[&str]) -> bool {
    columns.iter().all(|column| result.columns.iter().any(|name| name.eq_ignore_ascii_case(column)))
}

fn first_row<'a>(results: &'a [db::QueryResult], columns: &[&str]) -> Option<Row<'a>> {
    let result = results.iter().find(|result| has_columns(result, columns))?;
    result.rows.first().map(|cells| Row { columns: &result.columns, cells })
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
            Value::Number(number) => number.as_i64().or_else(|| number.as_f64().map(|value| value as i64)),
            Value::Bool(flag) => Some(i64::from(*flag)),
            Value::String(text) => text.trim().parse().ok(),
            _ => None,
        }
    }

    fn flag(&self, name: &str) -> bool {
        self.int(name).is_some_and(|value| value != 0)
    }
}

fn decode_inventory(results: &[db::QueryResult]) -> Result<(Vec<SqlServerAgentJob>, bool), &'static str> {
    let mut sets = results.iter().filter(|set| !set.columns.is_empty());
    let set = sets
        .next()
        .filter(|set| has_columns(set, &["job_id", "name", "enabled"]))
        .ok_or("SQL Server Agent did not return a job inventory.")?;
    if sets.next().is_some() {
        return Err("SQL Server Agent returned an ambiguous job inventory.");
    }
    let mut ids = std::collections::HashSet::new();
    let mut jobs = Vec::with_capacity(set.rows.len());
    for cells in &set.rows {
        let row = Row { columns: &set.columns, cells };
        let id = row.cell("job_id").and_then(Value::as_str).and_then(|id| uuid::Uuid::parse_str(id).ok());
        if cells.len() != set.columns.len()
            || !id.is_some_and(|id| ids.insert(id))
            || row.cell("name").and_then(Value::as_str).is_none_or(str::is_empty)
            || !matches!(row.int("enabled"), Some(0 | 1))
        {
            return Err("SQL Server Agent returned an incomplete job inventory.");
        }
        jobs.push(decode_job(&row));
    }
    Ok((jobs, set.truncated || set.has_more))
}

fn decode_notifications(row: &Row<'_>) -> Option<SqlServerAgentNotifications> {
    let channel = |level: &str, operator: Option<&str>| SqlServerAgentNotification {
        // Only an explicit integer zero means Never.
        level: row.cell(level).and_then(|v| v.as_i64().or_else(|| v.as_str()?.trim().parse().ok())),
        operator: operator
            .and_then(|key| row.cell(key)?.as_str())
            .filter(|name| !name.trim().is_empty())
            .map(str::to_owned),
    };
    let settings = SqlServerAgentNotifications {
        event_log: channel("notify_level_eventlog", None),
        email: channel("notify_level_email", Some("notify_email_operator")),
        net_send: channel("notify_level_netsend", Some("notify_netsend_operator")),
        pager: channel("notify_level_page", Some("notify_page_operator")),
    };
    let visible = [&settings.event_log, &settings.email, &settings.net_send, &settings.pager]
        .iter()
        .any(|channel| channel.level.is_some() || channel.operator.is_some());
    visible.then_some(settings)
}

fn decode_job(row: &Row<'_>) -> SqlServerAgentJob {
    SqlServerAgentJob {
        notifications: decode_notifications(row),
        job_id: row.text("job_id").unwrap_or_default(),
        name: row.text("name").unwrap_or_default(),
        enabled: row.flag("enabled"),
        description: row.text("description"),
        owner: row.text("owner"),
        category: row.text("category"),
        start_step_id: row.int("start_step_id"),
        date_created: row.text("date_created"),
        date_modified: row.text("date_modified"),
        last_run_date: row.int("last_run_date"),
        last_run_time: row.int("last_run_time"),
        last_run_outcome: row.int("last_run_outcome"),
        next_run_date: row.int("next_run_date"),
        next_run_time: row.int("next_run_time"),
        current_execution_status: row.int("current_execution_status"),
        current_execution_step: row.text("current_execution_step"),
        current_retry_attempt: row.int("current_retry_attempt"),
        has_step: row.flag("has_step"),
        has_schedule: row.flag("has_schedule"),
        ..SqlServerAgentJob::default()
    }
}

fn decode_job_activity(results: &[db::QueryResult], id: &str) -> Result<Option<SqlServerAgentJob>, String> {
    let set = single_job_result(results, &["job_id", "last_executed_step_id"])?;
    if set.truncated || set.has_more || set.rows.len() > 1 {
        return Err("SQL Server Agent returned incomplete job activity.".into());
    }
    let Some(cells) = set.rows.first() else { return Ok(None) };
    let row = Row { columns: &set.columns, cells };
    if !row.text("job_id").is_some_and(|job_id| job_id.eq_ignore_ascii_case(id)) {
        return Err("SQL Server Agent returned activity for a different job.".into());
    }
    let mut job = SqlServerAgentJob { job_id: id.to_owned(), ..Default::default() };
    merge_activity(&mut job, &row);
    Ok(Some(job))
}

fn decode_job_history(results: &[db::QueryResult], id: &str) -> Result<(Vec<SqlServerAgentJobHistory>, bool), String> {
    let set = single_job_result(results, &["instance_id", "run_status", "step_id"])?;
    let has_id = has_columns(set, &["job_id"]);
    let mut history = Vec::with_capacity(set.rows.len());
    for cells in &set.rows {
        let row = Row { columns: &set.columns, cells };
        if (has_id && !row.text("job_id").is_some_and(|job_id| job_id.eq_ignore_ascii_case(id)))
            || row.int("instance_id").is_none()
            || row.int("step_id").is_none()
            || row.int("run_status").is_none()
        {
            return Err("SQL Server Agent returned unverifiable history for the selected job.".into());
        }
        history.push(decode_history(&row));
    }
    Ok((history, set.truncated || set.has_more))
}

fn merge_activity(job: &mut SqlServerAgentJob, row: &Row<'_>) {
    job.start_execution_date = row.text("start_execution_date");
    job.stop_execution_date = row.text("stop_execution_date");
    job.next_scheduled_run_date = row.text("next_scheduled_run_date");
    job.last_executed_step_id = row.int("last_executed_step_id");
    job.last_executed_step_date = row.text("last_executed_step_date");
    job.last_run_retries = row.int("last_run_retries");
}

fn decode_step(row: &Row<'_>) -> SqlServerAgentJobStep {
    SqlServerAgentJobStep {
        step_id: row.int("step_id").unwrap_or_default(),
        step_name: row.text("step_name"),
        subsystem: row.text("subsystem"),
        command: row.text("command"),
        database_name: row.text("database_name"),
        server: row.text("server"),
        on_success_action: row.int("on_success_action"),
        on_success_step_id: row.int("on_success_step_id"),
        on_fail_action: row.int("on_fail_action"),
        on_fail_step_id: row.int("on_fail_step_id"),
        retry_attempts: row.int("retry_attempts"),
        retry_interval: row.int("retry_interval"),
        output_file_name: row.text("output_file_name"),
        proxy_id: row.int("proxy_id"),
        proxy_name: None,
        last_run_outcome: row.int("last_run_outcome"),
        last_run_duration: row.int("last_run_duration"),
        last_run_retries: row.int("last_run_retries"),
        last_run_date: row.int("last_run_date"),
        last_run_time: row.int("last_run_time"),
    }
}

fn decode_schedule(row: &Row<'_>) -> SqlServerAgentJobSchedule {
    SqlServerAgentJobSchedule {
        schedule_id: row.int("schedule_id"),
        schedule_uid: row.text("schedule_uid"),
        schedule_name: row.text("schedule_name").or_else(|| row.text("name")),
        enabled: row.flag("enabled"),
        freq_type: row.int("freq_type"),
        freq_interval: row.int("freq_interval"),
        freq_subday_type: row.int("freq_subday_type"),
        freq_subday_interval: row.int("freq_subday_interval"),
        freq_relative_interval: row.int("freq_relative_interval"),
        freq_recurrence_factor: row.int("freq_recurrence_factor"),
        active_start_date: row.int("active_start_date"),
        active_start_time: row.int("active_start_time"),
        active_end_date: row.int("active_end_date"),
        active_end_time: row.int("active_end_time"),
        next_run_date: row.int("next_run_date"),
        next_run_time: row.int("next_run_time"),
        shared_job_count: row.int("job_count").unwrap_or_default(),
    }
}

fn decode_history(row: &Row<'_>) -> SqlServerAgentJobHistory {
    SqlServerAgentJobHistory {
        instance_id: row.int("instance_id").unwrap_or_default(),
        step_id: row.int("step_id"),
        step_name: row.text("step_name"),
        run_status: row.int("run_status"),
        run_date: row.int("run_date"),
        run_time: row.int("run_time"),
        run_duration: row.int("run_duration"),
        retries_attempted: row.int("retries_attempted"),
        message: row.text("message"),
        sql_message_id: row.int("sql_message_id"),
        sql_severity: row.int("sql_severity"),
        server: row.text("server"),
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

    fn request(value: Value) -> Result<SqlServerAgentRequest, String> {
        serde_json::from_value(value).map_err(|_| "Invalid request.".to_string())
    }

    fn ordered(sql: &str, fragments: &[&str]) {
        let mut rest = sql;
        for fragment in fragments {
            rest = rest.split_once(fragment).expect(fragment).1;
        }
    }

    const JOB_ID: &str = "0A1B2C3D-0000-0000-0000-000000000001";

    #[test]
    fn job_rows_decode_by_column_name_and_tolerate_missing_columns() {
        let listed = result(
            &["job_id", "name", "enabled", "owner", "last_run_outcome", "has_step"],
            vec![vec![json!(JOB_ID), json!("Nightly sync"), json!(1), json!("sa"), json!(0), json!(1)]],
        );
        let job = decode_job(&Row { columns: &listed.columns, cells: &listed.rows[0] });
        assert_eq!(job.job_id, JOB_ID);
        assert!(job.enabled && job.has_step && !job.has_schedule);
        assert_eq!(job.last_run_outcome, Some(0));
        assert_eq!(job.current_execution_status, None);

        // SQL Server 2000 omits columns that newer releases return.
        let legacy = result(&["job_id", "name", "enabled"], vec![vec![json!("id"), json!("old"), json!(0)]]);
        let job = decode_job(&Row { columns: &legacy.columns, cells: &legacy.rows[0] });
        assert!(!job.enabled);
        assert_eq!(job.category, None);
    }

    #[test]
    fn result_sets_are_matched_by_their_columns_not_their_order() {
        let steps = result(&["step_id", "command"], vec![vec![json!(1), json!("SELECT 1")]]);
        let schedules = result(&["schedule_id", "freq_type"], vec![vec![json!(7), json!(4)]]);
        let results = vec![steps, schedules];
        assert!(has_columns(&results[0], &["step_id", "command"]));
        assert!(!has_columns(&results[0], &["schedule_id", "freq_type"]));
        assert_eq!(first_row(&results, &["schedule_id", "freq_type"]).and_then(|row| row.int("freq_type")), Some(4));
        assert!(first_row(&results, &["instance_id"]).is_none());
    }

    #[test]
    fn schedule_definition_requires_a_complete_result_even_when_there_are_no_rows() {
        let read = |sets: &[db::QueryResult]| {
            decode_job_definition_rows(sets, "sp_help_jobschedule", &["schedule_id", "freq_type"], decode_schedule)
        };
        let columns = ["freq_type", "schedule_uid", "job_count", "schedule_id", "name"];
        assert!(read(&[result(&columns, vec![])]).unwrap().is_empty());
        for sets in [vec![], vec![result(&["step_id", "command"], vec![])]] {
            assert!(read(&sets).unwrap_err().contains("did not return the expected job metadata"));
        }
        for (truncated, has_more) in [(true, false), (false, true)] {
            let mut page = result(&columns, vec![vec![json!(4), json!(UID), json!(2), json!(7), json!("Daily sync")]]);
            page.truncated = truncated;
            page.has_more = has_more;
            assert!(read(&[page]).unwrap_err().contains("incomplete job definition"));
        }
        let rows = read(&[result(&columns, vec![vec![json!(4), json!(UID), json!(2), json!(7), json!("Daily sync")]])])
            .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].schedule_id, Some(7));
        assert_eq!(rows[0].schedule_uid.as_deref(), Some(UID));
        assert_eq!(rows[0].schedule_name.as_deref(), Some("Daily sync"));
        assert_eq!(rows[0].shared_job_count, 2);
    }

    #[test]
    fn job_ids_are_canonicalized_before_they_reach_a_procedure() {
        assert_eq!(canonical_job_id(&format!(" {JOB_ID} ")).unwrap(), "N'0a1b2c3d-0000-0000-0000-000000000001'");
        for invalid in ["", "nightly", "0A1B2C3D'; DROP TABLE msdb.dbo.sysjobs; --"] {
            assert!(canonical_job_id(invalid).is_err());
        }
    }

    #[test]
    fn failures_map_to_the_state_the_ui_must_show() {
        assert_eq!(
            failure_status("The EXECUTE permission was denied on the object 'sp_help_job', database 'msdb'."),
            SqlServerAgentStatus::Denied
        );
        assert_eq!(failure_status("Invalid object name 'msdb.dbo.sp_help_job'."), SqlServerAgentStatus::Unsupported);
        assert_eq!(failure_status("A transport error occurred."), SqlServerAgentStatus::Error);
        assert!(agent_not_running("SQLServerAgent is not currently running so it cannot be notified of this action."));
        assert!(!agent_not_running("The EXECUTE permission was denied on the object 'sp_help_job'."));
    }

    #[test]
    fn only_editions_that_ship_the_agent_are_probed() {
        for edition in [1, 2, 3, 8] {
            assert!(agent_in_edition(edition));
        }
        for edition in [4, 5, 6, 9, 11] {
            assert!(!agent_in_edition(edition));
        }
    }

    #[test]
    fn inventory_preserves_visible_notification_settings() {
        let columns = [
            "job_id",
            "name",
            "enabled",
            "notify_level_eventlog",
            "notify_level_email",
            "notify_level_netsend",
            "notify_level_page",
            "notify_email_operator",
            "notify_netsend_operator",
            "notify_page_operator",
        ];
        let inventory = |columns: &[&str], extra: Vec<Value>| {
            let mut row = vec![json!(JOB_ID), json!("Synthetic"), json!(1)];
            row.extend(extra);
            let (jobs, _) = decode_inventory(&[result(columns, vec![row])]).unwrap();
            json!(jobs[0])["notifications"].clone()
        };
        assert_eq!(
            inventory(
                &columns,
                vec![json!(0), json!(1), json!(2), json!(3), json!("Mail"), json!("Network"), json!("Page")]
            ),
            json!({"eventLog":{"level":0,"operator":null},"email":{"level":1,"operator":"Mail"},
                "netSend":{"level":2,"operator":"Network"},"pager":{"level":3,"operator":"Page"}})
        );
        let partial = inventory(
            &columns,
            vec![json!(false), Value::Null, json!(17), json!(0.5), json!("Reader"), json!(" "), Value::Null],
        );
        assert_eq!(partial["email"], json!({"level":null,"operator":"Reader"}));
        assert_eq!(partial["netSend"], json!({"level":17,"operator":null}));
        assert_eq!(partial["eventLog"]["level"], Value::Null);
        assert_eq!(partial["pager"]["level"], Value::Null);
        assert_eq!(inventory(&columns[..3], vec![]), Value::Null);
        assert_eq!(inventory(&columns, vec![Value::Null; 7]), Value::Null);
    }

    #[test]
    fn inventory_requires_valid_job_metadata_and_preserves_a_confirmed_empty_list() {
        let columns = ["job_id", "name", "enabled"];
        let row = vec![json!(JOB_ID), json!("Nightly"), json!(1)];
        let mut truncated = result(&columns, vec![row.clone()]);
        truncated.has_more = true;
        assert!(decode_inventory(&[truncated]).unwrap().1);
        assert!(decode_inventory(&[result(&columns, Vec::new())]).unwrap().0.is_empty());
        assert!(decode_inventory(&[result(&["Error"], vec![])]).is_err());
        assert!(decode_inventory(&[result(&columns, vec![row.clone(), row])]).is_err());
        assert!(decode_inventory(&[result(&columns, vec![vec![json!(JOB_ID), Value::Null, json!(1)]])]).is_err());
    }

    #[test]
    fn history_and_activity_distinguish_empty_missing_and_foreign_results() {
        let history = ["job_id", "instance_id", "step_id", "run_status"];
        let activity = ["job_id", "last_executed_step_id"];
        assert!(decode_job_history(&[result(&history, vec![])], JOB_ID).unwrap().0.is_empty());
        assert!(decode_job_activity(&[result(&activity, vec![])], JOB_ID).unwrap().is_none());
        let invalid = [result(&["Error"], vec![vec![json!("Catalog not visible")]])];
        assert!(decode_job_history(&invalid, JOB_ID).is_err());
        assert!(decode_job_activity(&invalid, JOB_ID).is_err());
        assert!(decode_job_activity(&[result(&activity, vec![vec![json!(OTHER_JOB), json!(2)]])], JOB_ID).is_err());
        assert!(decode_job_history(
            &[result(&history, vec![vec![json!(OTHER_JOB), json!(3), json!(2), json!(0)]])],
            JOB_ID
        )
        .is_err());
        let mut more = result(&history, vec![vec![json!(JOB_ID), json!(3), json!(2), json!(0)]]);
        more.has_more = true;
        let (rows, truncated) = decode_job_history(&[more], JOB_ID).unwrap();
        assert!(truncated);
        assert_eq!(rows[0].step_id, Some(2));
    }

    #[test]
    fn the_stopped_service_fallback_keeps_role_visibility_and_never_drops_jobs() {
        assert!(STOPPED_JOB_LIST_SQL.contains("IS_SRVROLEMEMBER(N''sysadmin'') = 1"));
        assert!(STOPPED_JOB_LIST_SQL.contains("IS_MEMBER(N''SQLAgentReaderRole'') = 1"));
        assert!(STOPPED_JOB_LIST_SQL.contains("IS_MEMBER(N''SQLAgentOperatorRole'') = 1"));
        assert!(STOPPED_JOB_LIST_SQL.contains(
            "IS_MEMBER(N''SQLAgentUserRole'') = 1 AND j.owner_sid = SUSER_SID() AND j.originating_server_id = 0"
        ));
        assert!(STOPPED_JOB_LIST_SQL.contains("dbo.sysjobs_view"));
        for table in ["sysjobservers", "sysjobhistory", "sysjobsteps", "sysjobschedules", "sysschedules"] {
            assert!(!STOPPED_JOB_LIST_SQL.contains(table));
        }
        assert!(STOPPED_SCHEDULE_SQL.contains("s.next_run_date"));
        assert!(STOPPED_HISTORY_SQL.contains("h.step_id = 0"));
        assert!(!agent_not_running("Job already running (code: 22022, state: 1)"));
        assert!(!STOPPED_JOB_LIST_SQL.contains("DROP "));
        assert!(!STOPPED_JOB_LIST_SQL.contains("UPDATE "));
    }

    #[test]
    fn creating_a_job_orders_job_steps_schedules_then_the_local_server() {
        let request = request(json!({
            "kind": "saveJob", "name": "Nightly] sync", "description": "checks the ERP link", "enabled": true,
            "replaceSteps": true,
            "steps": [
                {"name": "Query ERP", "database": "db]α", "command": "SELECT 1;", "onSuccessAction": 4, "onSuccessStepId": 2, "onFailAction": 3, "onFailStepId": 0, "retryAttempts": 1, "retryInterval": 5},
                {"name": "Report", "command": "SELECT 2;", "onSuccessAction": 1, "onSuccessStepId": 0, "onFailAction": 2, "onFailStepId": 0, "retryAttempts": 0, "retryInterval": 0}
            ],
            "replaceSchedules": true,
            "schedules": [{"name": "Nightly", "enabled": true, "freqType": 4, "freqInterval": 1, "freqSubdayType": 1, "freqSubdayInterval": 0, "freqRelativeInterval": 0, "freqRecurrenceFactor": 1, "activeStartDate": 20251210, "activeStartTime": 30000, "activeEndDate": 99991231, "activeEndTime": 235959}]
        }))
        .unwrap();
        let statements = build_statements(&request).unwrap();
        ordered(
            &statements,
            &[
                "DECLARE @dbx_job_id uniqueidentifier;",
                "EXEC @dbx_rc = msdb.dbo.sp_add_job @job_name = N'Nightly] sync', @enabled = 1, @description = N'checks the ERP link', @job_id = @dbx_job_id OUTPUT;",
                "EXEC @dbx_rc = msdb.dbo.sp_add_jobstep @job_id = @dbx_job_id, @step_id = 1, @step_name = N'Query ERP', @subsystem = N'TSQL', @command = N'SELECT 1;', @retry_attempts = 1, @retry_interval = 5, @database_name = N'db]α';",
                "@step_id = 2, @step_name = N'Report'",
                "sp_update_jobstep @job_id = @dbx_job_id, @step_id = 1, @on_success_action = 4, @on_success_step_id = 2, @on_fail_action = 3, @on_fail_step_id = 0;",
                "EXEC @dbx_rc = msdb.dbo.sp_add_jobschedule @job_id = @dbx_job_id, @name = N'Nightly', @enabled = 1, @freq_type = 4",
                "@active_start_date = 20251210, @active_start_time = 30000, @active_end_date = 99991231, @active_end_time = 235959;",
                "EXEC @dbx_rc = msdb.dbo.sp_add_jobserver @job_id = @dbx_job_id, @server_name = N'(local)';",
            ],
        );
        let batch = wrap(&statements);
        ordered(
            &batch,
            &["USE [msdb]", "IF ISNULL(DB_ID(), 0) <> 4", "BEGIN TRY", "EXEC sys.sp_executesql N'", "END CATCH"],
        );
        ordered(
            &batch,
            &[
                "BEGIN TRANSACTION",
                "sp_add_job ",
                "IF @dbx_rc <> 0 RAISERROR",
                "sp_add_jobserver",
                "COMMIT TRANSACTION",
                "BEGIN CATCH",
                "ROLLBACK TRANSACTION",
                "AS dbx_security_message",
            ],
        );
        assert_eq!(statements.matches("EXEC @dbx_rc").count(), statements.matches("IF @dbx_rc <> 0 RAISERROR").count());
    }

    #[test]
    fn updating_a_job_only_replaces_what_the_caller_asked_to_replace() {
        let update = request(json!({
            "kind": "saveJob", "jobId": JOB_ID, "name": "Nightly sync", "enabled": false,
            "replaceSteps": false, "steps": [{"name": "ignored", "command": "SELECT 1;", "onSuccessAction": 1, "onSuccessStepId": 0, "onFailAction": 1, "onFailStepId": 0, "retryAttempts": 0, "retryInterval": 0}],
            "replaceSchedules": false, "schedules": [{"name": "ignored", "enabled": true, "freqType": 4, "freqInterval": 1, "freqSubdayType": 1, "freqSubdayInterval": 0, "freqRelativeInterval": 0, "freqRecurrenceFactor": 1, "activeStartDate": 20251210, "activeStartTime": 30000, "activeEndDate": 99991231, "activeEndTime": 235959}]
        }))
        .unwrap();
        let statements = build_statements(&update).unwrap();
        ordered(
            &statements,
            &[
                "EXEC @dbx_rc = msdb.dbo.sp_update_job @job_id = N'0a1b2c3d-0000-0000-0000-000000000001', @new_name = N'Nightly sync', @enabled = 0, @description = NULL;",
                "IF @dbx_rc <> 0 RAISERROR",
            ],
        );
        assert!(!statements.contains("dbo.sysjobs"));
        assert!(!statements.contains("sp_delete_jobstep"));
        assert!(!statements.contains("sp_add_jobstep"));
        assert!(!statements.contains("sp_detach_schedule"));
        assert!(!statements.contains("sp_add_jobschedule"));

        let replace = request(json!({
            "kind": "saveJob", "jobId": JOB_ID, "name": "Nightly sync", "enabled": true,
            "replaceSteps": true, "steps": [{"name": "Only step", "command": "SELECT 1;", "onSuccessAction": 1, "onSuccessStepId": 0, "onFailAction": 1, "onFailStepId": 0, "retryAttempts": 0, "retryInterval": 0}],
            "replaceSchedules": true, "schedules": [{"scheduleId": 7, "name": "Nightly", "enabled": true, "freqType": 4, "freqInterval": 1, "freqSubdayType": 1, "freqSubdayInterval": 0, "freqRelativeInterval": 0, "freqRecurrenceFactor": 1, "activeStartDate": 20251210, "activeStartTime": 30000, "activeEndDate": 99991231, "activeEndTime": 235959}]
        }))
        .unwrap();
        assert!(build_statements(&replace).unwrap_err().contains("versioned step plan"));
    }

    #[test]
    fn property_changes_only_execute_the_requested_parameters() {
        let id = canonical_job_id(JOB_ID).unwrap();
        for (changes, args) in [
            (json!({"description": "owner's edit"}), "@description = N'owner''s edit'"),
            (json!({"description": ""}), "@description = N''"),
            (json!({"enabled": false}), "@enabled = 0"),
            (json!({"name": " Renamed "}), "@new_name = N'Renamed'"),
        ] {
            let sql = statements(json!({"kind":"saveJob", "jobId":JOB_ID, "propertyChanges":changes})).unwrap();
            ordered(
                &sql,
                &[
                    "BEGIN TRANSACTION",
                    &format!("EXEC @dbx_rc = msdb.dbo.sp_update_job @job_id = {id}, {args};"),
                    "IF @dbx_rc <> 0 RAISERROR",
                    "COMMIT TRANSACTION",
                ],
            );
            assert_eq!(sql.matches("EXEC ").count(), 1);
            assert!(!sql.contains("dbo.sysjobs"));
        }
        let empty = statements(json!({"kind":"saveJob", "jobId":JOB_ID, "propertyChanges":{}})).unwrap();
        assert_eq!(empty, "DECLARE @dbx_rc int;\nBEGIN TRANSACTION;\nCOMMIT TRANSACTION;\n");
    }

    #[test]
    fn invalid_property_changes_are_rejected_before_execution() {
        for changes in [
            json!({"owner": "other"}),
            json!({"enabled": 0}),
            json!({"name":" "}),
            json!({"description":null}),
            json!({"description":"x".repeat(513)}),
            json!(["rename", false, "description"]),
            Value::Null,
        ] {
            assert!(statements(json!({"kind":"saveJob", "jobId":JOB_ID, "propertyChanges":changes})).is_err());
        }
        for extra in [
            json!({"updateProperties":false}),
            json!({"updateProperties":true}),
            json!({"enabled":true}),
            json!({"name":"legacy"}),
            json!({"description":"legacy"}),
            json!({"jobId":null}),
        ] {
            let mut edit = json!({"kind":"saveJob", "jobId":JOB_ID, "propertyChanges":{"description":"updated"}});
            edit.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            assert!(statements(edit).is_err());
        }
        assert!(statements(json!({"kind":"saveJob", "name":"new", "enabled":true, "propertyChanges":{}})).is_err());
        assert!(statements(json!({"kind":"saveJob", "name":"new"})).is_err());
    }

    fn plan_row(id: Option<i32>) -> Value {
        json!({"sourceStepId":id, "move":false, "definition":id.is_none().then(|| json!({
            "name":"Inserted", "command":"SELECT 1", "database":null, "retryAttempts":0, "retryInterval":0})),
            "onSuccessAction":1,"onSuccessStepId":0,"onFailAction":2,"onFailStepId":0})
    }

    fn planned(rows: Vec<Value>) -> Value {
        json!({"kind":"saveJob", "jobId":JOB_ID, "enabled":true, "name":"Job",
            "replaceSteps":false, "steps":[], "stepPlan":{"expectedVersion":7,"startStepId":1,"steps":rows}})
    }

    #[test]
    fn step_only_patch_locks_the_version_and_only_updates_the_job_start_step() {
        let mut edit = planned(vec![plan_row(Some(1))]);
        let fields = edit.as_object_mut().unwrap();
        fields.remove("name");
        fields.remove("enabled");
        fields.insert("propertyChanges".into(), json!({}));
        let sql = statements(edit).unwrap();
        ordered(
            &sql,
            &[
                "sysjobs WITH (UPDLOCK, HOLDLOCK)",
                "version_number = 7",
                "sysjobsteps WITH (UPDLOCK, HOLDLOCK)",
                "@start_step_id = 1",
            ],
        );
        let job_updates: Vec<_> = sql.lines().filter(|line| line.contains("sp_update_job @job_id")).collect();
        assert_eq!(
            job_updates,
            vec![format!(
                "EXEC @dbx_rc = msdb.dbo.sp_update_job @job_id = {}, @start_step_id = 1;",
                canonical_job_id(JOB_ID).unwrap()
            )]
        );
    }

    #[test]
    fn locked_plan_preserves_stationary_steps_and_defers_final_flow() {
        let mut moved = plan_row(Some(3));
        moved["move"] = json!(true);
        let mut opaque = plan_row(Some(1));
        opaque["onSuccessAction"] = json!(4);
        opaque["onSuccessStepId"] = json!(4);
        let sql = statements(planned(vec![moved, plan_row(None), opaque, plan_row(Some(2))])).unwrap();
        ordered(
            &sql,
            &[
                "BEGIN TRANSACTION",
                "sysjobs WITH (UPDLOCK, HOLDLOCK)",
                "version_number = 7",
                "DBX_STEPS_CHANGED:",
                "CONVERT(nvarchar(max), command)",
                "sysjobsteps WITH (UPDLOCK, HOLDLOCK)",
                "VALUES (3, 1, 0)",
                "VALUES (1, 0, 0)",
                "WHERE o.step_id IS NULL",
                "o.subsystem <> N'TSQL' AND (s.id IS NULL OR s.moved = 1 OR s.edited = 1)",
                "sysjobstepslogs l WITH (UPDLOCK, HOLDLOCK)",
                "sp_update_job @job_id",
                "s.id IS NULL OR s.moved = 1",
                "sp_delete_jobstep",
                "o.step_id < @remove",
                "@c = command",
                "FROM #dbx_original WHERE step_id = 3",
                "@step_id = 1, @subsystem = N'TSQL'",
                "@command = @c",
                "@database_user_name = @usr, @flags = @flags, @output_file_name = @output, @proxy_id = @proxy",
                "@step_id = 2, @subsystem = N'TSQL'",
                "@step_id = 3, @on_success_action = 4, @on_success_step_id = 4",
                "@start_step_id = 1",
                "COMMIT TRANSACTION",
            ],
        );
        assert!(!sql.contains("schedule"));
        assert_eq!(sql.matches("sp_add_jobstep").count(), 2);
        assert_eq!(sql.matches("EXEC @dbx_rc").count(), sql.matches("IF @dbx_rc <> 0").count());
    }

    #[test]
    fn new_plan_requires_new_sources_and_sets_start_after_forward_flow() {
        let mut req = planned(vec![plan_row(None), plan_row(None)]);
        req["jobId"] = Value::Null;
        assert!(statements(req.clone()).is_err());
        req["stepPlan"]["expectedVersion"] = Value::Null;
        req["stepPlan"]["startStepId"] = json!(2);
        req["stepPlan"]["steps"][1]["definition"]["name"] = json!("Second");
        req["stepPlan"]["steps"][0]["onSuccessAction"] = json!(4);
        req["stepPlan"]["steps"][0]["onSuccessStepId"] = json!(2);
        let sql = statements(req.clone()).unwrap();
        ordered(
            &sql,
            &[
                "sp_add_job ",
                "@step_name = N'Inserted'",
                "@step_name = N'Second'",
                "@on_success_action = 4, @on_success_step_id = 2",
                "@start_step_id = 2",
                "sp_add_jobserver",
            ],
        );
        assert!(!sql.contains("sp_delete_jobstep"));
        req["stepPlan"]["steps"][1]["sourceStepId"] = json!(1);
        assert!(statements(req).is_err());
    }

    #[test]
    fn rejects_invalid_plan_identity_version_definition_and_flow() {
        for rows in [
            vec![],
            vec![plan_row(Some(0))],
            vec![plan_row(Some(-1))],
            vec![plan_row(Some(1)), plan_row(Some(1))],
            vec![plan_row(Some(2)), plan_row(Some(1))],
        ] {
            assert!(statements(planned(rows)).is_err());
        }
        let base = planned(vec![plan_row(None)]);
        for (key, value) in [
            ("expectedVersion", json!(null)),
            ("expectedVersion", json!(-1)),
            ("startStepId", json!(0)),
            ("startStepId", json!(2)),
        ] {
            let mut bad = base.clone();
            bad["stepPlan"][key] = value;
            assert!(statements(bad).is_err());
        }
        for (key, value) in [
            ("definition", json!(null)),
            ("move", json!(true)),
            ("onSuccessAction", json!(3)),
            ("onFailAction", json!(4)),
            ("onFailStepId", json!(-1)),
            ("onSuccessStepId", json!(1)),
        ] {
            let mut bad = base.clone();
            bad["stepPlan"]["steps"][0][key] = value;
            assert!(statements(bad).is_err());
        }
        let mut mixed = base.clone();
        mixed["replaceSteps"] = json!(true);
        assert!(statements(mixed).is_err());
        let mut bad_retry = base;
        bad_retry["stepPlan"]["steps"][0]["definition"]["retryAttempts"] = json!(-1);
        assert!(statements(bad_retry).is_err());
    }

    const UID: &str = "00000000-0000-0000-0000-000000000007";
    const OTHER_JOB: &str = "00000000-0000-0000-0000-000000000002";

    fn definition(id: Option<i32>) -> Value {
        json!({"scheduleId": id, "name": "Shared 'weekly'", "enabled": false,
            "freqType": 8, "freqInterval": 65, "freqSubdayType": 2, "freqSubdayInterval": 30,
            "freqRelativeInterval": 0, "freqRecurrenceFactor": 2, "activeStartDate": 20240229,
            "activeStartTime": 83000, "activeEndDate": 99991231, "activeEndTime": 170045})
    }

    fn delta(job: Option<&str>, changes: Value) -> Value {
        json!({"kind": "saveJob", "jobId": job, "name": "Example", "enabled": true,
            "replaceSchedules": false, "schedules": [], "scheduleChanges": changes})
    }

    fn statements(value: Value) -> Result<String, String> {
        build_statements(&request(value)?)
    }

    fn shared_update() -> Value {
        let mut edited = definition(Some(7));
        edited["name"] = json!("Updated");
        json!({"kind": "update", "scheduleUid": UID, "original": definition(Some(7)),
            "schedule": edited, "expectedJobIds": [JOB_ID, OTHER_JOB]})
    }

    #[test]
    fn new_job_creates_and_attaches_by_identity() {
        let sql = statements(delta(
            None,
            json!([
                {"kind": "create", "schedule": definition(None)},
                {"kind": "attach", "scheduleId": 7, "scheduleUid": UID}
            ]),
        ))
        .unwrap();
        ordered(
            &sql,
            &[
                "BEGIN TRANSACTION",
                "sp_add_job ",
                "sp_add_jobschedule",
                "sysschedules WITH (UPDLOCK, HOLDLOCK)",
                &format!("schedule_id = 7 AND schedule_uid = N'{UID}'"),
                "IF EXISTS (SELECT 1 FROM msdb.dbo.sysjobschedules WITH (UPDLOCK, HOLDLOCK)",
                "sp_attach_schedule @job_id = @dbx_job_id, @schedule_id = 7;",
                "sp_add_jobserver",
                "COMMIT TRANSACTION",
            ],
        );
        assert!(!sql.contains("sp_detach_schedule"));
    }

    #[test]
    fn only_the_requested_attachment_is_detached() {
        let mut unchanged = delta(Some(JOB_ID), json!([]));
        unchanged["updateProperties"] = json!(false);
        let empty = statements(unchanged).unwrap();
        assert!(!empty.contains("schedule") && !empty.contains("sp_update_job"));
        let sql = statements(json!({"kind":"saveJob", "jobId":JOB_ID, "propertyChanges":{},
            "scheduleChanges":[{"kind":"detach", "scheduleId":7, "scheduleUid":UID}]}))
        .unwrap();
        assert!(!sql.contains("sp_update_job"));
        let job = canonical_job_id(JOB_ID).unwrap();
        ordered(
            &sql,
            &[
                "IF NOT EXISTS (SELECT 1 FROM msdb.dbo.sysjobschedules WITH (UPDLOCK, HOLDLOCK)",
                &format!("schedule_id = 7 AND job_id = {job}"),
                &format!("sp_detach_schedule @job_id = {job}, @schedule_id = 7, @delete_unused_schedule = 0;"),
            ],
        );
        assert_eq!(sql.matches("sp_detach_schedule").count(), 1);
        assert!(!sql.contains("WHILE") && !sql.contains("sp_update_schedule"));
    }

    #[test]
    fn shared_update_checks_definition_and_detects_equal_size_job_swaps() {
        let sql = statements(delta(Some(JOB_ID), json!([shared_update()]))).unwrap();
        let job = canonical_job_id(JOB_ID).unwrap();
        ordered(&sql, &["schedule_uid =", "CONVERT(varbinary(256), N'Shared ''weekly''')", "DATALENGTH(name)",
            "enabled = 0 AND freq_type = 8 AND freq_interval = 65 AND freq_subday_type = 2 AND freq_subday_interval = 30 AND freq_relative_interval = 0 AND freq_recurrence_factor = 2 AND active_start_date = 20240229 AND active_start_time = 83000 AND active_end_date = 99991231 AND active_end_time = 170045",
            "SELECT COUNT_BIG(*)", "WHERE schedule_id = 7) <> 2 OR EXISTS", &format!("WHERE schedule_id = 7 AND job_id NOT IN (N'{OTHER_JOB}', {job})"),
            "sp_update_schedule @schedule_id = 7, @new_name = N'Updated', @enabled = 0, @freq_type = 8, @freq_interval = 65, @freq_subday_type = 2, @freq_subday_interval = 30, @freq_relative_interval = 0, @freq_recurrence_factor = 2, @active_start_date = 20240229, @active_start_time = 83000, @active_end_date = 99991231, @active_end_time = 170045;",
            "IF @dbx_rc <> 0 RAISERROR", "COMMIT TRANSACTION"]);
        assert!(!sql.contains("sp_detach_schedule"));
    }

    #[test]
    fn ambiguous_or_unconfirmed_deltas_are_rejected() {
        let attach = json!({"kind":"attach", "scheduleId":7, "scheduleUid":UID});
        let detach = json!({"kind":"detach", "scheduleId":7, "scheduleUid":UID});
        let mut replaced = delta(Some(JOB_ID), json!([]));
        replaced["replaceSchedules"] = json!(true);
        let mut mixed = delta(Some(JOB_ID), json!([]));
        mixed["schedules"] = json!([definition(None)]);
        for bad in [
            replaced,
            mixed,
            delta(None, json!([detach])),
            delta(None, json!([shared_update()])),
            delta(Some(JOB_ID), json!([attach, detach])),
            delta(Some(JOB_ID), json!([attach, {"kind":"attach", "scheduleId":8, "scheduleUid":UID}])),
            delta(None, json!([{"kind":"create", "schedule":definition(Some(7))}])),
            delta(None, json!([{"kind":"attach", "scheduleId":0, "scheduleUid":UID}])),
            delta(None, json!([{"kind":"attach", "scheduleId":7, "scheduleUid":"invalid"}])),
        ] {
            assert!(statements(bad).is_err());
        }
        for ids in [json!([]), json!([OTHER_JOB]), json!([JOB_ID, JOB_ID.to_lowercase()]), json!([JOB_ID, "invalid"])] {
            let mut update = shared_update();
            update["expectedJobIds"] = ids;
            assert!(statements(delta(Some(JOB_ID), json!([update]))).is_err());
        }
        for side in ["original", "schedule"] {
            let mut update = shared_update();
            update[side]["activeStartDate"] = json!(20250229);
            assert!(statements(delta(Some(JOB_ID), json!([update]))).is_err());
            let mut incomplete = shared_update();
            incomplete[side].as_object_mut().unwrap().remove("enabled");
            assert!(statements(delta(Some(JOB_ID), json!([incomplete]))).is_err());
        }
        for id in [json!(null), json!(8)] {
            let mut update = shared_update();
            update["schedule"]["scheduleId"] = id;
            assert!(statements(delta(Some(JOB_ID), json!([update]))).is_err());
        }
    }

    #[test]
    fn delta_and_legacy_creates_validate_calendar_clock_and_recurrence() {
        for (field, invalid) in [
            ("activeStartDate", 20230229),
            ("activeEndDate", 20240431),
            ("activeEndDate", 20240101),
            ("activeStartTime", 126000),
            ("activeEndTime", 240000),
            ("activeEndTime", 170060),
            ("freqType", 3),
            ("freqInterval", 128),
            ("freqRecurrenceFactor", 0),
            ("freqSubdayInterval", 9),
            ("freqSubdayType", 5),
        ] {
            let mut schedule = definition(None);
            schedule[field] = json!(invalid);
            assert!(statements(delta(None, json!([{"kind":"create", "schedule":schedule}]))).is_err());
            assert!(statements(json!({"kind":"saveJob", "name":"Example", "enabled":true, "schedules":[schedule]}))
                .is_err());
        }
        for (freq, interval, relative, subday) in
            [(1, 0, 0, 0), (4, 2, 0, 8), (8, 127, 0, 4), (16, 31, 0, 1), (32, 10, 16, 2), (64, 0, 0, 0), (128, 0, 0, 0)]
        {
            let mut schedule = definition(None);
            schedule["freqType"] = json!(freq);
            schedule["freqInterval"] = json!(interval);
            schedule["freqRelativeInterval"] = json!(relative);
            schedule["freqSubdayType"] = json!(subday);
            assert!(statements(delta(None, json!([{"kind":"create", "schedule":schedule}]))).is_ok());
        }
    }

    #[test]
    fn job_actions_check_the_procedure_return_code_for_the_canonical_job_id() {
        let id = "N'0a1b2c3d-0000-0000-0000-000000000001'";
        for (action, call) in [
            (json!({"kind":"startJob", "jobId":JOB_ID}), format!("sp_start_job @job_id = {id}")),
            (
                json!({"kind":"startJob", "jobId":JOB_ID, "stepName":"Query ERP"}),
                format!("sp_start_job @job_id = {id}, @step_name = N'Query ERP'"),
            ),
            (json!({"kind":"stopJob", "jobId":JOB_ID}), format!("sp_stop_job @job_id = {id}")),
            (
                json!({"kind":"setEnabled", "jobId":JOB_ID, "enabled":true}),
                format!("sp_update_job @job_id = {id}, @enabled = 1"),
            ),
            (
                json!({"kind":"setEnabled", "jobId":JOB_ID, "enabled":false}),
                format!("sp_update_job @job_id = {id}, @enabled = 0"),
            ),
            (
                json!({"kind":"deleteJob", "jobId":JOB_ID}),
                format!("sp_delete_job @job_id = {id}, @delete_unused_schedule = 1"),
            ),
        ] {
            let sql = statements(action).unwrap();
            ordered(
                &sql,
                &["DECLARE @dbx_rc int;", &format!("EXEC @dbx_rc = msdb.dbo.{call};"), "IF @dbx_rc <> 0 RAISERROR"],
            );
            assert_eq!(sql.matches("EXEC ").count(), 1);
            assert!(!sql.contains("BEGIN TRANSACTION"));
        }
    }

    #[test]
    fn invalid_requests_never_reach_sql() {
        let step = json!({"name": "Query", "command": "SELECT 1;", "onSuccessAction": 1, "onSuccessStepId": 0, "onFailAction": 1, "onFailStepId": 0, "retryAttempts": 0, "retryInterval": 0});
        for value in [
            json!({"kind": "startJob", "jobId": "nightly"}),
            json!({"kind": "deleteJob", "jobId": "0A1B2C3D'; DROP TABLE msdb.dbo.sysjobs; --"}),
            json!({"kind": "saveJob", "name": "  ", "enabled": true}),
            json!({"kind": "saveJob", "name": "Nightly", "enabled": true, "replaceSteps": true, "steps": [{"name": "Query", "command": "SELECT 1;", "onSuccessAction": 2, "onSuccessStepId": 2, "onFailAction": 1, "onFailStepId": 0, "retryAttempts": 0, "retryInterval": 0}]}),
            json!({"kind": "saveJob", "name": "Nightly", "enabled": true, "replaceSteps": true, "steps": [{"name": "Query", "command": "SELECT 1;", "onSuccessAction": 9, "onSuccessStepId": 0, "onFailAction": 1, "onFailStepId": 0, "retryAttempts": 0, "retryInterval": 0}]}),
            json!({"kind": "saveJob", "name": "Nightly", "enabled": true, "replaceSteps": true, "steps": [step, {"name": "line\nbreak", "command": "SELECT 1;", "onSuccessAction": 1, "onSuccessStepId": 0, "onFailAction": 1, "onFailStepId": 0, "retryAttempts": 0, "retryInterval": 0}]}),
            json!({"kind": "saveJob", "name": "Nightly", "enabled": true, "replaceSchedules": true, "schedules": [{"name": "Nightly", "enabled": true, "freqType": 5, "freqInterval": 1, "freqSubdayType": 1, "freqSubdayInterval": 0, "freqRelativeInterval": 0, "freqRecurrenceFactor": 1, "activeStartDate": 20251210, "activeStartTime": 30000, "activeEndDate": 99991231, "activeEndTime": 235959}]}),
            json!({"kind": "saveJob", "name": "Nightly", "enabled": true, "sql": "EXEC sp_start_job"}),
        ] {
            let outcome = request(value).and_then(|request| build_statements(&request));
            assert!(outcome.is_err());
        }
    }

    #[test]
    fn the_batch_result_row_drives_the_outcome() {
        let applied = result(&["dbx_security_result", "dbx_security_message"], vec![vec![json!(0), json!(null)]]);
        assert!(matches!(decode_outcome(&[applied]), SqlServerAgentOutcome::Applied));

        let failed = result(
            &["dbx_security_result", "dbx_security_message"],
            vec![vec![
                json!(22022),
                json!("SQLServerAgent is not currently running so it cannot be notified of this action."),
            ]],
        );
        match decode_outcome(&[failed]) {
            SqlServerAgentOutcome::ServerError { code, message } => {
                assert_eq!(code, 22022);
                assert!(message.unwrap().contains("not currently running"));
            }
            other => panic!("unexpected outcome: {other:?}"),
        }
        let marker = || result(&["dbx_security_result", "dbx_security_message"], vec![vec![json!(0), Value::Null]]);
        for sets in [
            vec![],
            vec![marker(), marker()],
            vec![marker(), result(&["other"], vec![])],
            vec![result(&["dbx_security_result"], vec![vec![json!(0)]])],
            vec![result(&["dbx_security_result", "dbx_security_message"], vec![vec![json!(false), Value::Null]])],
        ] {
            assert!(matches!(decode_outcome(&sets), SqlServerAgentOutcome::Unknown));
        }
    }
}
