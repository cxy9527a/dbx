use std::{collections::HashSet, ops::ControlFlow};

use sqlparser::{
    ast::{BinaryOperator, Expr, Query, UnaryOperator, Visit, Visitor},
    dialect::MsSqlDialect,
    parser::Parser,
    tokenizer::{Token, Tokenizer, Whitespace},
};

use super::dialect::StructureDialect::SqlServer;
use super::util::{qualified_table, quote_ident, quote_string};
use super::{
    SqlServerConstraintBody, SqlServerConstraintDefinition, SqlServerConstraints, TableStructureSqlOptions,
    TableStructureSqlPlan, TableStructureSqlResult,
};
use crate::models::connection::DatabaseType;

fn identifier(value: &str) -> Result<(), String> {
    if value.trim().is_empty() || value.contains('\0') || value.encode_utf16().count() > 128 {
        return Err("SQL Server identifiers require 1 to 128 characters.".into());
    }
    Ok(())
}

fn validate_check(expression: &str) -> Result<(), String> {
    const INVALID: &str = "Enter one SQL Server CHECK expression without comments or subqueries.";
    let dialect = MsSqlDialect {};
    let tokens = Tokenizer::new(&dialect, expression).tokenize().map_err(|_| INVALID)?;
    // Only accept T-SQL quoting and operators. Other dialects' literal forms must not
    // hide delimiters from the parser that SQL Server would interpret as SQL.
    if expression.contains('\0')
        || !tokens.iter().all(|token| match token {
            Token::Word(word) => matches!(word.quote_style, None | Some('[' | '"')),
            Token::Whitespace(Whitespace::Space | Whitespace::Newline | Whitespace::Tab)
            | Token::Number(_, _)
            | Token::SingleQuotedString(_)
            | Token::NationalStringLiteral(_)
            | Token::LParen
            | Token::RParen
            | Token::Comma
            | Token::Period
            | Token::Eq
            | Token::Neq
            | Token::Lt
            | Token::Gt
            | Token::LtEq
            | Token::GtEq
            | Token::Plus
            | Token::Minus
            | Token::Mul
            | Token::Div
            | Token::Mod
            | Token::Ampersand
            | Token::Pipe
            | Token::Caret
            | Token::Tilde => true,
            _ => false,
        })
    {
        return Err(INVALID.into());
    }
    struct NoQueries;
    impl Visitor for NoQueries {
        type Break = ();
        fn pre_visit_query(&mut self, _: &Query) -> ControlFlow<()> {
            ControlFlow::Break(())
        }
    }
    let mut parser = Parser::new(&dialect).with_tokens(tokens);
    let expr = parser.parse_expr().map_err(|_| INVALID)?;
    if parser.peek_token().token != Token::EOF || !is_check_predicate(&expr) || expr.visit(&mut NoQueries).is_break() {
        return Err(INVALID.into());
    }
    Ok(())
}

fn is_check_predicate(expr: &Expr) -> bool {
    use BinaryOperator::{And, Eq, Gt, GtEq, Lt, LtEq, NotEq, Or};
    match expr {
        Expr::Nested(inner) | Expr::UnaryOp { op: UnaryOperator::Not, expr: inner } => is_check_predicate(inner),
        Expr::BinaryOp { left, op: And | Or, right } => is_check_predicate(left) && is_check_predicate(right),
        Expr::BinaryOp { op: Eq | NotEq | Lt | Gt | LtEq | GtEq, .. }
        | Expr::Between { .. }
        | Expr::Like { .. }
        | Expr::InList { .. }
        | Expr::IsNull(_)
        | Expr::IsNotNull(_)
        | Expr::IsDistinctFrom(_, _)
        | Expr::IsNotDistinctFrom(_, _) => true,
        _ => false,
    }
}

fn clause(def: &SqlServerConstraintDefinition, available: &HashSet<&str>) -> Result<String, String> {
    let body = match &def.body {
        SqlServerConstraintBody::Check { expression } => {
            validate_check(expression)?;
            format!("CHECK ({})", expression.trim())
        }
        SqlServerConstraintBody::Unique { columns } => {
            if columns.is_empty() {
                return Err("Select at least one UNIQUE column.".into());
            }
            let mut seen = HashSet::new();
            for column in columns {
                identifier(column)?;
                if !available.contains(column.as_str()) || !seen.insert(column) {
                    return Err(format!("Missing or repeated UNIQUE column: {column}"));
                }
            }
            let keys = columns.iter().map(|key| quote_ident(SqlServer, key)).collect::<Vec<_>>().join(", ");
            format!("UNIQUE ({keys})")
        }
    };
    Ok(format!("CONSTRAINT {} {body}", quote_ident(SqlServer, &def.name)))
}

fn validate_scope(options: &TableStructureSqlOptions, constraints: &SqlServerConstraints) -> Result<(), String> {
    if options.database_type != Some(DatabaseType::SqlServer)
        || options.driver_profile.as_deref() == Some("sqlserver-legacy")
        || options.is_gaussdb_m_mode
        || options.foreign_table
        || options.table_type.as_deref().is_some_and(|kind| kind != "table")
        || options.schema.as_deref().is_some_and(|schema| schema.starts_with("__dbx_sqlserver_linked__:"))
    {
        return Err("Named SQL Server constraints require a local SQL Server table.".into());
    }
    identifier(&options.table_name)?;
    let mut names = HashSet::new();
    for name in options
        .primary_key_name
        .iter()
        .chain(options.foreign_keys.iter().filter(|key| !key.marked_for_drop).map(|key| &key.name))
    {
        names.insert(name.to_lowercase());
    }
    let mut ids = HashSet::new();
    for change in &constraints.changes {
        if let Some(original) = &change.original {
            identifier(&original.definition.name)?;
            if original.object_id == 0 || !ids.insert(original.object_id) {
                return Err("Invalid or repeated original constraint.".into());
            }
        }
        if let Some(target) = &change.target {
            identifier(&target.name)?;
            if !names.insert(target.name.to_lowercase()) {
                return Err(format!("Duplicate constraint name: {}", target.name));
            }
        } else if change.original.is_none() {
            return Err("A constraint change needs an original or target.".into());
        }
    }
    Ok(())
}

pub(super) fn create_clauses(
    options: &TableStructureSqlOptions,
    constraints: &SqlServerConstraints,
) -> Result<Vec<String>, String> {
    validate_scope(options, constraints)?;
    if constraints.baseline.is_some() || constraints.changes.iter().any(|change| change.original.is_some()) {
        return Err("Creating a table requires new constraint definitions.".into());
    }
    let columns = options.columns.iter().filter(|c| !c.marked_for_drop).map(|c| c.name.as_str()).collect();
    constraints.changes.iter().filter_map(|c| c.target.as_ref()).map(|target| clause(target, &columns)).collect()
}

fn alter_batch(
    mut options: TableStructureSqlOptions,
    constraints: SqlServerConstraints,
) -> Result<Vec<String>, String> {
    validate_scope(&options, &constraints)?;
    let baseline = constraints.baseline.as_ref().ok_or("Refresh the table before editing constraints.")?;
    identifier(&baseline.schema)?;
    if baseline.table_id == 0
        || baseline.modified.is_empty()
        || baseline.database.is_empty()
        || baseline.table_name != options.table_name
        || options.schema.as_deref().is_some_and(|s| !s.is_empty() && s != baseline.schema)
    {
        return Err("The constraint draft belongs to a different table. Refresh its metadata.".into());
    }
    options.schema = Some(baseline.schema.clone());
    let table = qualified_table(SqlServer, Some(&baseline.schema), &options.table_name);
    let columns = if options.columns.is_empty() {
        baseline.columns.iter().map(String::as_str).collect()
    } else {
        options.columns.iter().filter(|c| !c.marked_for_drop).map(|c| c.name.as_str()).collect()
    };
    let stale = "THROW 50001, N'Table or constraint metadata changed. Refresh the table definition.', 1;";
    let mut guards = vec![format!(
        "IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE object_id = {} AND object_id = OBJECT_ID(N{}, N'U') AND CONVERT(char(23), modify_date, 121) = {}) {stale}",
        baseline.table_id, quote_string(&table), quote_string(&baseline.modified)
    )];
    let mut drops = Vec::new();
    let mut adds = Vec::new();
    for change in &constraints.changes {
        if let Some(source) = &change.original {
            let old = &source.definition;
            let sql_type = match old.body {
                SqlServerConstraintBody::Check { .. } => "C",
                SqlServerConstraintBody::Unique { .. } => "UQ",
            };
            guards.push(format!("IF NOT EXISTS (SELECT 1 FROM sys.objects WHERE parent_object_id = {} AND object_id = {} AND type = '{sql_type}' AND name = N{}) {stale}", baseline.table_id, source.object_id, quote_string(&old.name)));
            if let Some(new) = &change.target {
                if new.body == old.body {
                    if new.name != old.name {
                        let old_name = qualified_table(SqlServer, Some(&baseline.schema), &old.name);
                        adds.push(format!(
                            "EXEC sys.sp_rename @objname=N{}, @newname=N{}, @objtype=N'OBJECT';",
                            quote_string(&old_name),
                            quote_string(&new.name)
                        ));
                    }
                    continue;
                }
                if !source.rebuildable {
                    return Err(format!("Constraint {} has catalog properties that this designer cannot reproduce. Only rename or drop it.", old.name));
                }
            }
            if source.referenced {
                return Err(format!(
                    "A foreign key references {}. Its UNIQUE constraint must remain in place.",
                    old.name
                ));
            }
            drops.push(format!("ALTER TABLE {table} DROP CONSTRAINT {};", quote_ident(SqlServer, &old.name)));
        }
        if let Some(new) = &change.target {
            adds.push(format!("ALTER TABLE {table} ADD {};", clause(new, &columns)?));
        }
    }
    let ordinary = super::build_table_structure_change_sql(options);
    if !ordinary.warnings.is_empty() {
        return Err(ordinary.warnings.join("\n"));
    }
    drops.extend(ordinary.statements);
    drops.extend(adds);
    if drops.is_empty() {
        return Ok(vec![]);
    }
    // Execute each DDL at a nested compilation level so a bad replacement column or
    // expression reaches CATCH, even if the preceding DROP has already succeeded.
    let ddl = drops
        .iter()
        .map(|sql| format!("EXEC sys.sp_executesql N{};", quote_string(sql)))
        .collect::<Vec<_>>()
        .join("\n");
    let guards = guards.join("\n");
    let database = quote_string(&baseline.database);
    Ok(vec![format!(
        "IF @@TRANCOUNT <> 0 THROW 50001, N'Finish the active transaction before editing constraints.', 1;
IF DB_NAME() <> N{database} {stale}
DECLARE @restore_abort bit = CASE WHEN @@OPTIONS & 16384 = 0 THEN 1 ELSE 0 END;
SET XACT_ABORT ON;
BEGIN TRY
    BEGIN TRANSACTION;
    DECLARE @lock int;
    SELECT TOP (1) @lock = 1 FROM {table} WITH (TABLOCKX, HOLDLOCK);
{guards}
{ddl}
    COMMIT TRANSACTION;
END TRY
BEGIN CATCH
    IF XACT_STATE() <> 0 ROLLBACK TRANSACTION;
    IF @restore_abort = 1 SET XACT_ABORT OFF;
    THROW;
END CATCH;
IF @restore_abort = 1 SET XACT_ABORT OFF;"
    )])
}

pub(super) fn build_changes(
    options: TableStructureSqlOptions,
    constraints: SqlServerConstraints,
) -> TableStructureSqlPlan {
    let sql = match alter_batch(options, constraints) {
        Ok(statements) => TableStructureSqlResult { statements, warnings: vec![] },
        Err(error) => TableStructureSqlResult { statements: vec![], warnings: vec![error] },
    };
    TableStructureSqlPlan { sql_server_constraint_contract: Some(1), ..sql.into() }
}
