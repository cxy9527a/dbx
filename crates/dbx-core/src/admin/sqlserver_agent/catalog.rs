use super::{db, run, AppState, Row};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Catalog {
    Alerts,
    Operators,
    Proxies,
    Subsystems,
}

impl Catalog {
    fn procedure(self) -> &'static str {
        match self {
            Self::Alerts => "msdb.dbo.sp_help_alert",
            Self::Operators => "msdb.dbo.sp_help_operator",
            Self::Proxies => "msdb.dbo.sp_help_proxy",
            Self::Subsystems => "msdb.dbo.sp_enum_sqlagent_subsystems",
        }
    }

    fn columns(self) -> &'static [&'static str] {
        match self {
            Self::Alerts => &["name", "enabled", "category_name", "severity", "message_id"],
            Self::Operators => &["name", "enabled", "id"],
            Self::Proxies => &["name", "enabled", "description", "proxy_id"],
            Self::Subsystems => &["subsystem", "description", "max_worker_threads", "subsystem_id"],
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CatalogStatus {
    Available,
    Incomplete,
    Unsupported,
    Denied,
    Error,
}

#[derive(Serialize)]
pub struct CatalogResult {
    status: CatalogStatus,
    // Positional cells follow the catalog's fixed display projection.
    rows: Vec<Vec<Option<String>>>,
}

const LIMIT: usize = 5000;

fn decode(kind: Catalog, sets: &[db::QueryResult]) -> CatalogResult {
    let mut result = CatalogResult { status: CatalogStatus::Incomplete, rows: Vec::new() };
    let mut sets = sets.iter().filter(|set| !set.columns.is_empty());
    let Some(set) = sets.next() else { return result };
    if sets.next().is_some() {
        return result;
    }
    if let Some(error) = super::first_row(std::slice::from_ref(set), &["catalog_error"]) {
        result.status = match error.int("catalog_error") {
            Some(229 | 230 | 262 | 297 | 300 | 916 | 15151 | 15247) => CatalogStatus::Denied,
            Some(208 | 2812 | 40515) => CatalogStatus::Unsupported,
            _ => CatalogStatus::Error,
        };
        return result;
    }
    let columns = kind.columns();
    if !super::has_columns(set, columns) {
        return result;
    }
    let mut incomplete = set.truncated || set.has_more || set.rows.len() > LIMIT;
    for cells in set.rows.iter().take(LIMIT) {
        let row = Row { columns: &set.columns, cells };
        if cells.len() != set.columns.len() || row.cell(columns[0]).and_then(|v| v.as_str()).is_none_or(str::is_empty) {
            incomplete = true;
            continue;
        }
        result.rows.push(
            columns
                .iter()
                .map(|key| {
                    if *key == "enabled" {
                        match row.int(key) {
                            Some(value @ (0 | 1)) => Some(value.to_string()),
                            _ => {
                                incomplete = true;
                                None
                            }
                        }
                    } else {
                        row.text(key)
                    }
                })
                .collect(),
        );
    }
    result.status = if incomplete { CatalogStatus::Incomplete } else { CatalogStatus::Available };
    result
}

pub async fn read(state: &AppState, connection_id: &str, kind: Catalog) -> CatalogResult {
    let sql = format!(
        "BEGIN TRY EXEC {}; END TRY BEGIN CATCH SELECT ERROR_NUMBER() AS catalog_error; END CATCH",
        kind.procedure()
    );
    match run(state, connection_id, &sql, LIMIT + 1).await {
        Ok(sets) => decode(kind, &sets),
        Err(error) => CatalogResult {
            status: match super::failure_status(&error) {
                super::SqlServerAgentStatus::Denied => CatalogStatus::Denied,
                super::SqlServerAgentStatus::Unsupported => CatalogStatus::Unsupported,
                _ if error.contains("timed out") => CatalogStatus::Incomplete,
                _ => CatalogStatus::Error,
            },
            rows: Vec::new(),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn fixture(columns: &[&str], rows: serde_json::Value) -> db::QueryResult {
        serde_json::from_value(json!({"columns": columns, "rows": rows, "affected_rows": 0, "execution_time_ms": 0}))
            .unwrap()
    }

    #[test]
    fn projects_only_display_fields() {
        let proxy = fixture(
            &["proxy_id", "name", "credential_identity", "enabled", "description"],
            json!([[3, "ETL", "private", true, "Daily imports"]]),
        );
        let operator = fixture(&["id", "name", "enabled", "email_address"], json!([[1, "On call", 0, "private"]]));
        for (kind, set, expected) in [
            (Catalog::Proxies, proxy, json!([["ETL", "1", "Daily imports", "3"]])),
            (Catalog::Operators, operator, json!([["On call", "0", "1"]])),
        ] {
            assert_eq!(
                serde_json::to_value(decode(kind, &[set])).unwrap(),
                json!({"status":"available","rows":expected})
            );
        }
    }

    #[test]
    fn distinguishes_empty_incomplete_and_server_failures() {
        let mut empty = fixture(Catalog::Alerts.columns(), json!([]));
        assert!(matches!(decode(Catalog::Alerts, std::slice::from_ref(&empty)).status, CatalogStatus::Available));
        empty.truncated = true;
        assert!(matches!(decode(Catalog::Alerts, &[empty]).status, CatalogStatus::Incomplete));
        assert!(matches!(decode(Catalog::Alerts, &[]).status, CatalogStatus::Incomplete));
        for (code, status) in [(229, "denied"), (2812, "unsupported")] {
            let result = decode(Catalog::Alerts, &[fixture(&["catalog_error"], json!([[code]]))]);
            assert_eq!(serde_json::to_value(result).unwrap()["status"], status);
        }
    }
}
