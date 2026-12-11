use dbx_sql_schema::table_structure_sql::{
    build_create_table_sql, build_table_structure_change_sql_plan, TableStructureSqlOptions,
};
use serde_json::{json, Value};

fn draft(changes: Value, create: bool) -> TableStructureSqlOptions {
    let mut options = json!({"databaseType":"sqlserver", "schema":"own]er", "tableName":"t]'", "sqlServerConstraints":{"changes": changes}});
    if create {
        options["columns"] = json!([{"id":"one","name":"a]","dataType":"int","isNullable":false},{"id":"two","name":"b,c","dataType":"int","isNullable":true}]);
    } else {
        options["sqlServerConstraints"]["baseline"] = json!({"database":"chosen", "schema":"own]er", "tableName":"t]'", "tableId":42, "modified":"2026-01-13 10:00:00.000", "columns":["a]","b,c"]});
    }
    serde_json::from_value(options).unwrap()
}
fn check(expression: &str) -> Value {
    json!({"kind":"check","name":"ck]'","expression":expression})
}
fn unique(columns: &[&str]) -> Value {
    json!({"kind":"unique","name":"u]q","columns":columns})
}
fn source(def: Value) -> Value {
    json!({"objectId":73,"definition":def,"rebuildable":true})
}

#[test]
fn create_inlines_named_check_and_ordered_unique_with_delimited_identifiers() {
    let opts =
        draft(json!([{"target":check("[a]]] >= 0 AND N'a;''b' <> N''")},{"target":unique(&["b,c", "a]"])}]), true);
    let plan = build_create_table_sql(opts);
    assert!(plan.warnings.is_empty(), "{:?}", plan.warnings);
    assert_eq!(plan.statements.len(), 1);
    assert!(plan.statements[0].contains("CREATE TABLE [own]]er].[t]]']"));
    assert!(plan.statements[0].contains("CONSTRAINT [ck]]'] CHECK ([a]]] >= 0 AND N'a;''b' <> N'')"));
    assert!(plan.statements[0].contains("CONSTRAINT [u]]q] UNIQUE ([b,c], [a]]])"));
}

#[test]
fn replacement_locks_checks_identity_and_executes_as_one_rollbackable_batch() {
    let plan = build_table_structure_change_sql_plan(
        draft(json!([{"original":source(unique(&["a]"])),"target":unique(&["b,c","a]"])}]), false),
        None,
    );
    assert!(plan.sql.warnings.is_empty(), "{:?}", plan.sql.warnings);
    assert_eq!(plan.sql_server_constraint_contract, Some(1));
    assert_eq!(plan.sql.statements.len(), 1);
    let sql = &plan.sql.statements[0];
    for guard in [
        "DB_NAME() <> N'chosen'",
        "TABLOCKX, HOLDLOCK",
        "object_id = 42",
        "object_id = 73",
        "type = 'UQ'",
        "modify_date",
        "ROLLBACK TRANSACTION",
        "THROW;",
    ] {
        assert!(sql.contains(guard), "{guard}");
    }
    let ordered = [
        "BEGIN TRANSACTION;",
        "EXEC sys.sp_executesql N'ALTER TABLE [own]]er].[t]]''] DROP CONSTRAINT [u]]q]",
        "ADD CONSTRAINT [u]]q] UNIQUE ([b,c], [a]]])",
        "COMMIT TRANSACTION;",
    ];
    let mut rest = sql.as_str();
    for fragment in ordered {
        rest = rest.split_once(fragment).unwrap().1;
    }
    assert!(!sql.contains("CASCADE"));
}

#[test]
fn incomplete_or_unsafe_targets_never_emit_a_drop_or_partial_create() {
    for bad in [
        check(""),
        check("[a]]]"),
        check("[a]]] > 0 AND 1"),
        check("([a]]] > 0); SELECT 1"),
        check("1=1) UNIQUE ([a]]])"),
        check("1 IN (SELECT 1)"),
        check("1=1 -- comment"),
        unique(&[]),
        unique(&["a]", "a]"]),
        unique(&["missing"]),
    ] {
        let create = build_create_table_sql(draft(json!([{"target":bad}]), true));
        let alter = build_table_structure_change_sql_plan(
            draft(json!([{"original":source(check("x=1")), "target":bad}]), false),
            None,
        );
        for result in [create, alter.sql] {
            assert!(result.statements.is_empty() && !result.warnings.is_empty(), "{bad}");
        }
    }
    let create = build_create_table_sql(draft(json!([{"target":check("1=1")},{"target":check("2=2")}]), true));
    assert!(create.statements.is_empty() && !create.warnings.is_empty());
}

#[test]
fn names_can_change_in_place_but_a_referenced_key_cannot_be_dropped_or_rebuilt() {
    let mut old = source(unique(&["a]"]));
    old["referenced"] = true.into();
    old["rebuildable"] = false.into();
    let mut renamed = old["definition"].clone();
    renamed["name"] = "n'ew]".into();
    let result = build_table_structure_change_sql_plan(draft(json!([{"original":old,"target":renamed}]), false), None);
    let sql = &result.sql.statements[0];
    assert!(sql.contains("sp_rename") && !sql.contains("DROP CONSTRAINT"));
    for target in [Value::Null, unique(&["b,c"])] {
        let plan = build_table_structure_change_sql_plan(draft(json!([{"original":old,"target":target}]), false), None);
        assert!(plan.sql.statements.is_empty() && !plan.sql.warnings.is_empty());
    }
}

#[test]
fn stale_targets_non_tables_and_other_engines_fail_closed() {
    use dbx_sql_schema::models::connection::DatabaseType;
    let options = draft(json!([{"target":unique(&["a]"])}]), false);
    for changed in [
        TableStructureSqlOptions { table_name: "other".into(), ..options.clone() },
        TableStructureSqlOptions { table_type: Some("view".into()), ..options.clone() },
        TableStructureSqlOptions { database_type: Some(DatabaseType::Postgres), ..options },
    ] {
        let plan = build_table_structure_change_sql_plan(changed, None);
        assert!(plan.sql.statements.is_empty() && !plan.sql.warnings.is_empty());
    }
}
