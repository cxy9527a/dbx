use crate::{SqlServerClient, SqlServerSecurityOutcome};
use futures::TryStreamExt;
use tiberius::{Column, ColumnType, Query, QueryItem, Row};
use tracing::instrument::WithSubscriber;

#[derive(Debug, PartialEq, Eq)]
pub enum SqlServerLinkedWriteResult {
    Applied,
    EncryptionRequired,
    Unknown,
    ServerError { code: u32, message: Option<String>, completed_operations: Option<usize> },
}

impl SqlServerClient {
    /// The caller must discard this session after the single write, including after an unknown outcome.
    pub async fn execute_linked_server_batch(&mut self, sql: &str, parameters: &[&str], expected_operations: usize) -> SqlServerLinkedWriteResult {
        use SqlServerLinkedWriteResult::{EncryptionRequired, Unknown};
        async {
            let sensitive = !parameters.is_empty();
            let response = if sensitive {
                match self.execute_security_batch("SELECT 0 AS dbx_security_result", true).await {
                    SqlServerSecurityOutcome::Applied => (),
                    SqlServerSecurityOutcome::EncryptionRequired => return EncryptionRequired,
                    _ => return Unknown,
                }
                let mut query = Query::new(sql);
                for value in parameters {
                    query.bind(*value);
                }
                query.query(&mut *self).await
            } else {
                self.simple_query(sql).await
            };
            let Ok(mut stream) = response else { return Unknown };
            let mut marker = TerminalMarker::default();
            loop {
                match stream.try_next().await {
                    Ok(Some(QueryItem::Metadata(meta))) => marker.begin_set(marker_schema(meta.columns())),
                    Ok(Some(QueryItem::Row(row))) if marker.in_marker_set => marker.row(decode(&row, sensitive, expected_operations)),
                    Ok(Some(QueryItem::Row(_))) => (),
                    Ok(None) => return marker.finish(),
                    Err(_) => return Unknown,
                }
            }
        }
        .with_subscriber(tracing::subscriber::NoSubscriber::default())
        .await
    }
}

fn marker_schema(columns: &[Column]) -> bool {
    columns.iter().map(|c| (c.name(), c.column_type())).eq([
        ("dbx_security_result", ColumnType::Int4),
        ("dbx_security_message", ColumnType::NVarchar),
        ("dbx_linked_completed", ColumnType::Int4),
    ])
}

fn decode(row: &Row, sensitive: bool, expected: usize) -> Option<SqlServerLinkedWriteResult> {
    outcome(row.try_get::<i32, _>(0).ok()??, row.try_get::<&str, _>(1).ok()?, row.try_get::<i32, _>(2).ok()?, sensitive, expected)
}

fn outcome(
    code: i32,
    message: Option<&str>,
    completed: Option<i32>,
    sensitive: bool,
    expected: usize,
) -> Option<SqlServerLinkedWriteResult> {
    let completed_operations = completed.map(usize::try_from).transpose().ok()?;
    if completed_operations.is_some_and(|count| count > expected) { return None; }
    Some(match u32::try_from(code).ok()? {
        0 if completed_operations == Some(expected) && message.is_none() => SqlServerLinkedWriteResult::Applied,
        0 => return None,
        code => SqlServerLinkedWriteResult::ServerError {
            code,
            message: if sensitive { None } else { message.map(str::to_owned) },
            completed_operations,
        },
    })
}

#[derive(Default)]
struct TerminalMarker {
    in_marker_set: bool,
    saw_row: bool,
    candidate: Option<SqlServerLinkedWriteResult>,
}

impl TerminalMarker {
    fn begin_set(&mut self, is_marker: bool) {
        self.in_marker_set = is_marker;
        self.candidate = None;
    }

    fn row(&mut self, value: Option<SqlServerLinkedWriteResult>) {
        // Do not reset saw_row at metadata boundaries: two marker rows are ambiguous even in separate sets.
        self.candidate = if self.saw_row { None } else { value };
        self.saw_row = true;
    }

    fn finish(self) -> SqlServerLinkedWriteResult {
        self.candidate.unwrap_or(SqlServerLinkedWriteResult::Unknown)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use SqlServerLinkedWriteResult::*;

    #[test]
    fn only_one_terminal_marker_confirms() {
        let mut marker = TerminalMarker::default();
        marker.begin_set(false);
        marker.begin_set(true);
        marker.row(outcome(0, None, Some(3), true, 3));
        assert_eq!(marker.finish(), Applied);
        for next_set in [None, Some(false), Some(true)] {
            let mut marker = TerminalMarker::default();
            marker.begin_set(true);
            marker.row(Some(Applied));
            if let Some(is_marker) = next_set {
                marker.begin_set(is_marker);
            }
            if marker.in_marker_set {
                marker.row(Some(Applied));
            }
            assert_eq!(marker.finish(), Unknown);
        }
    }

    #[test]
    fn missing_or_invalid_marker_is_unknown() {
        let mut marker = TerminalMarker::default();
        marker.begin_set(true);
        assert_eq!(marker.finish(), Unknown);
        for count in [None, Some(-1), Some(2), Some(4)] {
            assert_eq!(outcome(0, None, count, false, 3), None);
        }
        assert_eq!(outcome(-1, None, None, false, 3), None);
        assert_eq!(outcome(0, Some("unexpected"), Some(3), false, 3), None);
        assert_eq!(outcome(50000, None, Some(4), false, 3), None);
        let mut columns = vec![
            Column::new("dbx_security_result".into(), ColumnType::Int4),
            Column::new("dbx_security_message".into(), ColumnType::NVarchar),
        ];
        assert!(!marker_schema(&columns));
        columns.push(Column::new("dbx_linked_completed".into(), ColumnType::Int4));
        assert!(marker_schema(&columns));
        columns[1] = Column::new("dbx_security_message".into(), ColumnType::BigVarChar);
        assert!(!marker_schema(&columns));
    }

    #[test]
    fn sensitive_marker_keeps_only_numeric_details() {
        for sensitive in [false, true] {
            assert_eq!(
                outcome(15007, Some("synthetic diagnostic"), Some(2), sensitive, 3),
                Some(ServerError {
                    code: 15007,
                    message: (!sensitive).then(|| "synthetic diagnostic".into()),
                    completed_operations: Some(2),
                })
            );
        }
    }
}
