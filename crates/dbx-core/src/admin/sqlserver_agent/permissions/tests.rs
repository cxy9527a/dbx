use super::{
    db, job_from_results, job_query, role_from_results, AgentJobPermissions, AgentRole, JobAccess,
    SqlServerAgentRequest,
};
use serde_json::{json, Value};

const JOB_ID: &str = "01234567-89ab-4cde-8123-456789abcdef";
const NO_ACTIONS: AgentJobPermissions = AgentJobPermissions {
    can_edit: false,
    can_delete: false,
    can_start: false,
    can_start_at_step: false,
    can_stop: false,
    can_set_enabled: false,
};
const ALL_ACTIONS: AgentJobPermissions = AgentJobPermissions {
    can_edit: true,
    can_delete: true,
    can_start: true,
    can_start_at_step: true,
    can_stop: true,
    can_set_enabled: true,
};

fn one_row(fields: Value) -> db::QueryResult {
    let (columns, cells): (Vec<_>, Vec<_>) = fields.as_object().expect("named fixture columns").iter().unzip();
    serde_json::from_value(json!({"columns": columns, "rows": [cells], "affected_rows": 0, "execution_time_ms": 0}))
        .expect("query result fixture")
}

fn memberships([sysadmin, user, reader, operator]: [u8; 4]) -> Value {
    json!({"is_sysadmin": sysadmin, "is_agent_user": user, "is_agent_reader": reader, "is_agent_operator": operator})
}

fn local_job(owned: bool) -> Value {
    json!({
        "job_id": JOB_ID.to_ascii_uppercase(), "owned": owned, "local_origin": 1,
        "local_target": 1, "remote_targets": 0, "version_number": 17, "start_step_id": 3
    })
}

fn job_access(results: &[db::QueryResult], role: AgentRole) -> Option<JobAccess> {
    job_from_results(results, uuid::Uuid::parse_str(JOB_ID).unwrap(), role)
}

#[track_caller]
fn assert_actions(actual: AgentJobPermissions, expected: AgentJobPermissions) {
    assert_eq!(actual, expected);
    for (allowed, payload) in [
        (expected.can_edit, json!({"kind": "saveJob", "jobId": JOB_ID, "name": "Inventory", "enabled": true})),
        (expected.can_delete, json!({"kind": "deleteJob", "jobId": JOB_ID})),
        (expected.can_set_enabled, json!({"kind": "setEnabled", "jobId": JOB_ID, "enabled": true})),
        (expected.can_set_enabled, json!({"kind": "setEnabled", "jobId": JOB_ID, "enabled": false})),
        (expected.can_start, json!({"kind": "startJob", "jobId": JOB_ID})),
        (expected.can_start, json!({"kind": "startJob", "jobId": JOB_ID, "stepName": "  "})),
        (expected.can_start_at_step, json!({"kind": "startJob", "jobId": JOB_ID, "stepName": "Collect inventory"})),
        (expected.can_stop, json!({"kind": "stopJob", "jobId": JOB_ID})),
        (false, json!({"kind": "saveJob", "name": "New inventory", "enabled": true})),
    ] {
        let request: SqlServerAgentRequest = serde_json::from_value(payload.clone()).expect("valid Agent request");
        assert_eq!(actual.allows(&request), allowed, "{payload}");
    }
}

#[test]
fn highest_confirmed_membership_determines_role_and_can_create() {
    for (flags, expected_role, can_create) in [
        ([0, 0, 0, 0], AgentRole::None, false),
        ([0, 1, 0, 0], AgentRole::User, true),
        ([0, 0, 1, 0], AgentRole::Reader, true),
        ([0, 1, 1, 0], AgentRole::Reader, true),
        ([0, 0, 0, 1], AgentRole::Operator, true),
        ([0, 1, 1, 1], AgentRole::Operator, true),
        ([1, 0, 0, 0], AgentRole::Sysadmin, true),
        ([1, 1, 1, 1], AgentRole::Sysadmin, true),
    ] {
        let role = role_from_results(&[one_row(memberships(flags))]);
        assert!(role == Some(expected_role), "membership flags {flags:?}");
        assert_eq!(role.map(AgentRole::can_create), Some(can_create), "membership flags {flags:?}");
    }
}

#[test]
fn routine_fallback_preserves_target_type_and_uses_server_resolved_owner_identity() {
    let id = uuid::Uuid::parse_str(JOB_ID).unwrap();
    let facts = [one_row(json!({"caller_sid":"0x1A42", "owner_sid":"0x1a42", "local_origin":1}))];
    let other = [one_row(json!({"caller_sid":"0xFFFF", "owner_sid":"0x1A42", "local_origin":1}))];
    for kind in [0, 1, 2] {
        let results = [one_row(
            json!({"job_id":JOB_ID,"owner":"fixture owner","originating_server":"TEST\\INSTANCE","type":kind,"version_number":5,"start_step_id":2}),
        )];
        let job = super::reported_job(&results, id).unwrap();
        let query = super::procedure_identity(&job).unwrap();
        assert!(query.contains("SUSER_SID(@owner)") && query.contains("SERVERPROPERTY(N''ServerName'')"));
        let access = super::from_procedure(&job, &facts, AgentRole::Reader).unwrap();
        assert_eq!((access.permissions.can_edit, access.permissions.can_start), (kind != 2, kind == 1));
        let operator = super::from_procedure(&job, &other, AgentRole::Operator).unwrap();
        assert!(!operator.permissions.can_edit);
        assert_eq!(operator.permissions.can_start_at_step, kind == 1);
        let unknown = [one_row(json!({"caller_sid":"0x1A42","owner_sid":null,"local_origin":1}))];
        assert!(super::from_procedure(&job, &unknown, AgentRole::Reader).is_none());
        assert!(super::reported_job(&results, uuid::Uuid::nil()).is_none());
    }
    for invalid in ["", "0x", "0xF", "non-hex", "0xGG"] {
        assert!(super::security_id(invalid).is_none());
    }
    assert!(super::catalog_denied("SELECT 被拒绝 (code: 229, state: 1)"));
    assert!(!super::catalog_denied("Connection lost"));
}

#[test]
fn unknown_membership_leaves_the_role_undetermined() {
    for (column, value) in [
        ("is_sysadmin", Value::Null),
        ("is_agent_operator", json!(2)),
        ("is_agent_reader", json!("unknown")),
        ("is_agent_user", Value::Null),
    ] {
        let mut flags = memberships([0, 1, 0, 0]);
        flags[column] = value;
        assert!(role_from_results(&[one_row(flags)]).is_none(), "{column}");
    }
}

#[test]
fn job_query_compares_owner_sid_with_the_current_login_on_sql_server() {
    let literal = super::super::canonical_job_id(JOB_ID).unwrap();
    let query = job_query(&literal).split_whitespace().collect::<Vec<_>>().join(" ").to_ascii_lowercase();
    assert!(query.contains("j.owner_sid is null or suser_sid() is null then null"));
    assert!(query.contains("when j.owner_sid = suser_sid() then 1 else 0 end as owned"));
    assert!(query.contains("j.job_id = @id"));
}

#[test]
fn local_job_owners_need_an_agent_role_to_act() {
    let sets = [one_row(local_job(true))];
    assert_actions(job_access(&sets, AgentRole::None).unwrap().permissions, NO_ACTIONS);
    for role in [AgentRole::User, AgentRole::Reader, AgentRole::Operator, AgentRole::Sysadmin] {
        assert_actions(job_access(&sets, role).unwrap().permissions, ALL_ACTIONS);
    }
}

#[test]
fn users_and_readers_cannot_act_on_another_owners_local_job() {
    let sets = [one_row(local_job(false))];
    assert_actions(job_access(&sets, AgentRole::User).unwrap().permissions, NO_ACTIONS);
    let reader = job_access(&sets, AgentRole::Reader).expect("metadata for the visible job");
    assert_eq!(reader.version, Some(17));
    assert_eq!(reader.start_step, Some(3));
    assert_actions(reader.permissions, NO_ACTIONS);
}

#[test]
fn operators_can_run_and_toggle_another_owners_local_job() {
    let mut job = local_job(false);
    job["owned"] = json!("0");
    job["local_target"] = json!("1");
    let sets = [one_row(job)];
    let operator = job_access(&sets, AgentRole::Operator).unwrap();
    assert_actions(operator.permissions, AgentJobPermissions { can_edit: false, can_delete: false, ..ALL_ACTIONS });
}

#[test]
fn locally_managed_multiserver_jobs_allow_sysadmin_actions_except_step_start() {
    for local_target in [0, 1] {
        for owned in [false, true] {
            let mut job = local_job(owned);
            job["remote_targets"] = json!(1);
            job["local_target"] = json!(local_target);
            let sets = [one_row(job)];
            let admin = job_access(&sets, AgentRole::Sysadmin).unwrap();
            assert_actions(admin.permissions, AgentJobPermissions { can_start_at_step: false, ..ALL_ACTIONS });
            for role in [AgentRole::User, AgentRole::Reader, AgentRole::Operator] {
                assert_actions(job_access(&sets, role).unwrap().permissions, NO_ACTIONS);
            }
        }
    }
}

#[test]
fn definitions_from_a_remote_msx_cannot_be_edited_or_deleted() {
    let mut job = local_job(true);
    job["local_origin"] = json!(0);
    let sets = [one_row(job)];
    for role in [AgentRole::User, AgentRole::Reader, AgentRole::Operator, AgentRole::Sysadmin] {
        let permissions = job_access(&sets, role).unwrap().permissions;
        assert!(!permissions.can_edit);
        assert!(!permissions.can_delete);
    }
}

#[test]
fn local_jobs_without_targets_cannot_start_or_stop() {
    let mut job = local_job(true);
    job["local_target"] = json!(0);
    let sets = [one_row(job)];
    for role in [AgentRole::User, AgentRole::Reader, AgentRole::Operator, AgentRole::Sysadmin] {
        let access = job_access(&sets, role).unwrap();
        assert_actions(
            access.permissions,
            AgentJobPermissions { can_start: false, can_start_at_step: false, can_stop: false, ..ALL_ACTIONS },
        );
    }
}

#[test]
fn role_and_job_require_one_complete_unambiguous_row() {
    #[track_caller]
    fn rejects(change: impl Fn(&mut Vec<db::QueryResult>)) {
        let mut roles = vec![one_row(memberships([1, 1, 1, 1]))];
        let mut jobs = vec![one_row(local_job(true))];
        change(&mut roles);
        change(&mut jobs);
        assert!(role_from_results(&roles).is_none());
        assert!(job_access(&jobs, AgentRole::Sysadmin).is_none());
    }

    rejects(Vec::clear);
    rejects(|sets| sets[0].rows.clear());
    rejects(|sets| sets[0].truncated = true);
    rejects(|sets| sets[0].has_more = true);
    rejects(|sets| {
        sets[0].columns.pop();
        sets[0].rows[0].pop();
    });
    rejects(|sets| {
        sets[0].rows[0].pop();
    });
    rejects(|sets| sets[0].columns[0] = sets[0].columns[1].clone());
    rejects(|sets| {
        let set = &mut sets[0];
        let column = set.columns[0].clone();
        let cell = set.rows[0][0].clone();
        set.columns.push(column);
        set.rows[0].push(cell);
    });
    rejects(|sets| {
        let duplicate = sets[0].rows[0].clone();
        sets[0].rows.push(duplicate);
    });
    rejects(|sets| sets.push(sets[0].clone()));
}

#[test]
fn unknown_job_facts_or_another_job_id_yield_no_access() {
    for column in ["owned", "local_origin", "local_target", "remote_targets"] {
        for invalid in [Value::Null, json!(2), json!("unknown")] {
            let mut job = local_job(true);
            job[column] = invalid;
            assert!(job_access(&[one_row(job)], AgentRole::Sysadmin).is_none(), "{column}");
        }
    }
    for id in [json!("01234567-89ab-4cde-8123-456789abcdee"), json!("unknown"), Value::Null] {
        let mut job = local_job(true);
        job["job_id"] = id;
        assert!(job_access(&[one_row(job)], AgentRole::Sysadmin).is_none());
    }
}

#[tokio::test]
async fn legacy_agent_reads_other_owners_job_after_catalog_denial() {
    use super::super::{
        apply_sqlserver_agent, sqlserver_agent_job_detail, sqlserver_agent_overview, SqlServerAgentOutcome,
        SqlServerAgentStatus,
    };
    use crate::connection::{AppState, PoolKind};
    use crate::db::agent_driver::{AgentDriverClient, AgentLaunchSpec, AgentRuntimeClient};

    let directory = tempfile::tempdir().unwrap();
    let storage = crate::persistence::test_storage::open(&directory.path().join("storage.db")).await.unwrap();
    let state = AppState::new_with_plugin_and_agent_dir_and_app_version(
        storage,
        directory.path().join("plugins"),
        directory.path().join("agents"),
        "test",
    );
    let config = serde_json::from_value(json!({
        "id":"fixture", "name":"Agent fixture", "db_type":"sqlserver", "driver_profile":"sqlserver-legacy",
        "host":"fixture.invalid", "port":1433, "username":"fixture_caller", "password":""
    }))
    .unwrap();
    state.configs.write().await.insert("fixture".into(), config);

    let script = r#"import json, re, sys
scenario, job_id, trace = sys.argv[1:]

def query(sql):
    if 'engine_edition' in sql:
        return dict(engine_edition=3)
    if 'sysjobs_view' in sql and job_id not in sql:
        assert scenario == 'stopped-reader'
        if 'sysjobschedules' in sql or 'sysjobhistory' in sql:
            raise PermissionError()
        assert 'sysjobsteps' not in sql and 'sysjobservers' not in sql
        return dict(job_id=job_id, name='Nightly inventory', enabled=1, owner='fixture_owner')
    if 'is_agent_reader' in sql:
        if scenario == 'role-denied':
            raise PermissionError()
        return dict(is_sysadmin=0, is_agent_user=0, is_agent_reader=1, is_agent_operator=int(scenario == 'operator'))
    if 'dm_server_services' in sql:
        if scenario == 'role-denied':
            raise PermissionError()
        if 'filename' not in sql or 'sqlagent.exe' not in sql:
            return dict(status=None)
        return dict(status=1 if scenario == 'stopped-reader' else 4)
    if 'sysjobs_view' in sql and job_id in sql:
        raise PermissionError()
    if 'caller_sid' in sql and 'local_origin' in sql and "'fixture_owner'" in sql and "'fixture_site'" in sql:
        return dict(caller_sid='0x22' if scenario.startswith('owner-') else '0x11', owner_sid='0x22', local_origin=1)
    if 'has_perms_by_name' in sql and 'step_catalog' in sql and 'job_catalog' in sql:
        return dict(job_catalog=int(scenario == 'owner-editable'), step_catalog=1)
    if 'sysproxies' in sql and job_id in sql:
        raise PermissionError()

    proc = re.search(r'\bmsdb\.dbo\.(sp_help_job\w*)\b', sql)
    assert proc, sql
    name = proc[1]
    if '@job_id' in sql:
        assert re.search(r"@job_id\s*=\s*n?'" + job_id + "'", sql), sql
    elif name not in ('sp_help_job', 'sp_help_jobactivity'):
        raise ValueError(sql)
    if name == 'sp_help_job':
        if '@job_id' not in sql:
            return dict(job_id=job_id, name='Nightly inventory', enabled=1, owner='fixture_owner',
                        notify_level_email=2, notify_email_operator='Fixture operator')
        assert re.search(r"@job_aspect\s*=\s*n?'job'", sql), sql
        return dict(job_id=job_id, owner='fixture_owner', originating_server=None if scenario == 'no-origin' else 'fixture_site',
                    type=1, version_number=17, start_step_id=3)
    if name == 'sp_help_jobactivity':
        return dict(job_id=job_id, last_executed_step_id=3)
    if name == 'sp_help_jobstep':
        return dict(step_id=3, step_name='Count items', command='SELECT 42', subsystem='TSQL')
    if name == 'sp_help_jobschedule':
        return dict(schedule_id=41, name='Nightly', enabled=1, freq_type=4, freq_interval=1)
    if name == 'sp_help_jobhistory':
        assert re.search(r"@mode\s*=\s*n?'full'", sql), sql
        return dict(instance_id=72, step_id=3, run_status=0, message='Fixture count failed')
    raise ValueError(sql)

print(json.dumps({'ready': True}), flush=True)
for line in sys.stdin:
    req = json.loads(line)
    reply = dict(jsonrpc='2.0', id=req['id'])
    with open(trace, 'a') as log:
        print(req['method'], file=log)
    try:
        if req['method'] == 'handshake':
            reply['result'] = dict(protocolVersion=2, agentProtocolVersion=2, capabilities=['multi_session'])
        else:
            assert req['method'] == 'execute_query', req['method']
            row = query(req['params']['sql'].lower())
            reply['result'] = dict(columns=list(row), rows=[list(row.values())], affected_rows=0, execution_time_ms=1)
    except PermissionError:
        reply['error'] = dict(code=229, message='Fixture catalog access refused (code: 229, state: 1)')
    except Exception as err:
        with open(trace, 'a') as log:
            print('unexpected:', repr(err), file=log)
        reply['error'] = dict(code=-1, message=str(err))
    print(json.dumps(reply), flush=True)
"#;
    let python = if cfg!(windows) { "python" } else { "python3" };
    for scenario in
        ["reader", "operator", "no-origin", "role-denied", "stopped-reader", "owner-editable", "owner-properties"]
    {
        let trace = directory.path().join(scenario);
        let launch = AgentLaunchSpec::new(python).with_args([
            "-I",
            "-u",
            "-c",
            script,
            scenario,
            JOB_ID,
            trace.to_str().unwrap(),
        ]);
        let runtime = AgentRuntimeClient::spawn(launch, "test").await.unwrap();
        runtime.increment_session_count();
        state
            .update_connection_pools(|pools| {
                pools.insert(
                    "fixture".into(),
                    PoolKind::agent(AgentDriverClient::shared_session(runtime.clone(), scenario.into())),
                );
            })
            .await;

        let overview = sqlserver_agent_overview(&state, "fixture").await;
        assert_eq!(overview.status, SqlServerAgentStatus::Available, "{scenario}: {overview:?}");
        assert_eq!(overview.can_create_jobs, (scenario != "role-denied").then_some(true));
        let [job] = overview.jobs.as_slice() else { panic!("{scenario}: {:?}", overview.jobs) };
        assert_eq!((job.job_id.as_str(), job.owner.as_deref()), (JOB_ID, Some("fixture_owner")));
        assert_eq!(job.last_executed_step_id, Some(3));
        if scenario == "stopped-reader" {
            assert!(job.notifications.is_none());
        } else {
            let settings = job.notifications.as_ref().unwrap();
            assert_eq!(settings.email.level, Some(2));
            assert_eq!(settings.email.operator.as_deref(), Some("Fixture operator"));
            assert!(settings.event_log.level.is_none());
        }

        let detail = sqlserver_agent_job_detail(&state, "fixture", &job.job_id).await;
        assert_eq!(detail.status, SqlServerAgentStatus::Available, "{scenario}: {detail:?}");
        use super::super::SqlServerAgentServiceState::{Running, Stopped, Unknown};
        let expected_service = match scenario {
            "stopped-reader" => Stopped,
            "role-denied" => Unknown,
            _ => Running,
        };
        assert_eq!(overview.service, expected_service, "{scenario}");
        if scenario == "stopped-reader" {
            assert!(overview.history_reason.is_some() && overview.schedules_reason.is_some());
        }
        let expected = match scenario {
            "reader" | "stopped-reader" => Some(NO_ACTIONS),
            "operator" => Some(AgentJobPermissions { can_edit: false, can_delete: false, ..ALL_ACTIONS }),
            "owner-editable" | "owner-properties" => Some(ALL_ACTIONS),
            _ => None,
        };
        assert_eq!(detail.job_permissions, expected, "{scenario}");
        assert_eq!(
            (detail.step_version, detail.start_step_id),
            ((scenario == "owner-editable").then_some(17), expected.map(|_| 3))
        );
        let [step] = detail.steps.as_slice() else { panic!("{scenario}: {:?}", detail.steps) };
        assert_eq!((step.step_id, step.command.as_deref()), (3, Some("SELECT 42")));
        let [schedule] = detail.schedules.as_slice() else { panic!("{scenario}: {:?}", detail.schedules) };
        assert_eq!(
            (schedule.schedule_id, schedule.schedule_name.as_deref(), schedule.freq_type),
            (Some(41), Some("Nightly"), Some(4))
        );
        let [history] = detail.history.as_slice() else { panic!("{scenario}: {:?}", detail.history) };
        assert_eq!((history.instance_id, history.step_id, history.run_status), (72, Some(3), Some(0)));
        assert_eq!(history.message.as_deref(), Some("Fixture count failed"));

        let reads = std::fs::read_to_string(&trace).unwrap();
        assert!(!reads.contains("unexpected:"), "{scenario}: {reads}");
        if scenario == "operator" {
            let request = SqlServerAgentRequest::StopJob { job_id: job.job_id.clone() };
            let outcome = apply_sqlserver_agent(&state, "fixture", request).await;
            assert!(
                matches!(outcome, SqlServerAgentOutcome::Rejected { ref reason } if reason.contains("legacy")),
                "{outcome:?}"
            );
            assert_eq!(std::fs::read_to_string(&trace).unwrap(), reads, "legacy apply dispatched an RPC");
        }
        runtime.kill();
    }
}
