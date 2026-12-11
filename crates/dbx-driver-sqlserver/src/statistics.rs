use crate::{SqlServerBatchResult, SqlServerClient};
use std::net::{Shutdown, TcpStream};
use tiberius::{error::Error as TdsError, Row};

#[derive(Debug)]
pub enum StatisticsError {
    Unavailable(String),
    Query { detail: String, completed: Vec<SqlServerBatchResult> },
    SessionLost(String),
}

impl std::fmt::Display for StatisticsError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Unavailable(detail) => write!(f, "SQL Server IO/TIME statistics are unavailable. {detail}"),
            Self::Query { detail, .. } => f.write_str(detail),
            Self::SessionLost(detail) => write!(f, "SQL Server statistics session was disconnected. {detail}"),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct Settings {
    io: bool,
    time: bool,
}

const ENABLED: Settings = Settings { io: true, time: true };

impl Settings {
    fn decode<'a>(rows: impl Iterator<Item = Option<(&'a str, &'a str)>>) -> Option<Self> {
        let mut settings = Self::default();
        let mut recognized = false;
        for entry in rows {
            let (option, value) = entry?;
            // These option names are part of USEROPTIONS row data. Column captions are localized.
            match option.trim().to_ascii_lowercase().as_str() {
                "language" | "dateformat" | "textsize" | "isolation level" => recognized = true,
                "statistics io" if value.eq_ignore_ascii_case("SET") => settings.io = true,
                "statistics time" if value.eq_ignore_ascii_case("SET") => settings.time = true,
                "statistics io" | "statistics time" => return None,
                _ => (),
            }
        }
        recognized.then_some(settings)
    }

    fn from_rows(rows: &[Row]) -> Option<Self> {
        Self::decode(rows.iter().map(|row| {
            if row.columns().len() != 2 {
                return None;
            }
            Some((row.try_get::<&str, _>(0).ok()??, row.try_get::<&str, _>(1).ok()??))
        }))
    }

    async fn snapshot(client: &mut SqlServerClient) -> Result<Option<Self>, TdsError> {
        // SET options inside EXEC revert on return. Prove both rows and INFO delivery before changing the outer scope.
        let sql = "DBCC USEROPTIONS WITH NO_INFOMSGS; EXEC(N'SET STATISTICS IO ON; SET STATISTICS TIME ON; \
                   DBCC USEROPTIONS WITH NO_INFOMSGS; PRINT N''DBX statistics INFO probe''')";
        let (sets, messages) = crate::sqlserver::capture_sqlserver_messages(async {
            client.simple_query(sql).await?.into_results().await
        })
        .await;
        Ok(match sets?.as_slice() {
            [original, probe]
                if Self::from_rows(probe) == Some(ENABLED)
                    && messages.iter().any(|message| message == "DBX statistics INFO probe") =>
            {
                Self::from_rows(original)
            }
            _ => None,
        })
    }

    async fn apply(self, client: &mut SqlServerClient) -> Result<bool, TdsError> {
        let sql = match (self.io, self.time) {
            (true, true) => "SET STATISTICS IO ON; SET STATISTICS TIME ON",
            (true, false) => "SET STATISTICS IO ON; SET STATISTICS TIME OFF",
            (false, true) => "SET STATISTICS IO OFF; SET STATISTICS TIME ON",
            (false, false) => "SET STATISTICS IO OFF; SET STATISTICS TIME OFF",
        };
        let sets =
            client.simple_query(format!("{sql}; DBCC USEROPTIONS WITH NO_INFOMSGS")).await?.into_results().await?;
        Ok(matches!(sets.as_slice(), [rows] if Self::from_rows(rows) == Some(self)))
    }
}

/// Holds the connection's fail-closed guard across setup, the user batch and verified restoration.
/// A dropped future runs Drop synchronously while the caller still owns the client lock.
struct SqlServerStatistics {
    previous: Settings,
    socket: Option<TcpStream>,
}

impl Drop for SqlServerStatistics {
    fn drop(&mut self) {
        if let Some(socket) = &self.socket {
            let _ = socket.shutdown(Shutdown::Both);
        }
    }
}

impl SqlServerStatistics {
    pub async fn enable(client: &mut SqlServerClient) -> Result<Self, StatisticsError> {
        let socket = client.socket.try_clone().map_err(|e| StatisticsError::Unavailable(e.to_string()))?;
        let mut guard = Self { previous: Settings::default(), socket: Some(socket) };
        guard.previous = match Settings::snapshot(client).await {
            Ok(Some(settings)) => settings,
            response => {
                let detail = match response {
                    Err(TdsError::Server(error)) if error.class() < 20 => error.to_string(),
                    Err(error) => return Err(StatisticsError::SessionLost(error.to_string())),
                    _ => "This driver and server did not confirm IO/TIME settings and INFO messages.".to_owned(),
                };
                guard.socket = None; // No SET was issued.
                return Err(StatisticsError::Unavailable(detail));
            }
        };
        if guard.previous != ENABLED {
            let reason = match ENABLED.apply(client).await {
                Ok(true) => return Ok(guard),
                Ok(false) => "The server did not confirm both statistics options.".to_owned(),
                Err(TdsError::Server(error)) => error.to_string(),
                Err(error) => return Err(StatisticsError::SessionLost(error.to_string())),
            };
            guard.restore(client).await?;
            return Err(StatisticsError::Unavailable(reason));
        }
        Ok(guard)
    }

    pub async fn restore(mut self, client: &mut SqlServerClient) -> Result<(), StatisticsError> {
        match self.previous.apply(client).await {
            Ok(true) => {
                self.socket = None;
                Ok(())
            }
            _ => Err(StatisticsError::SessionLost("The original IO/TIME settings could not be verified.".into())),
        }
    }
}

pub async fn execute_statistics_batch(
    client: &mut SqlServerClient,
    sql: &str,
    max_rows: Option<usize>,
) -> Result<Vec<SqlServerBatchResult>, StatisticsError> {
    use futures::FutureExt;
    std::panic::AssertUnwindSafe(execute_guarded(client, sql, max_rows))
        .catch_unwind()
        .await
        .unwrap_or_else(|_| Err(StatisticsError::SessionLost("The TDS driver could not decode the response.".into())))
}

async fn execute_guarded(
    client: &mut SqlServerClient,
    sql: &str,
    max_rows: Option<usize>,
) -> Result<Vec<SqlServerBatchResult>, StatisticsError> {
    let guard = SqlServerStatistics::enable(client).await?;
    let mut completed = Vec::new();
    let result = match crate::sqlserver::simple_batch_results(client, sql, max_rows, &mut completed).await {
        Ok(()) => Ok(completed),
        // An ordinary server error arrives after the terminal tokens. Transport failures may leave unread bytes.
        Err(TdsError::Server(error)) if error.class() < 20 => Err(StatisticsError::Query { detail: error.to_string(), completed }),
        Err(error) => return Err(StatisticsError::SessionLost(error.to_string())),
    };
    guard.restore(client).await?;
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn statistics_requires_a_recognized_complete_useroptions_result() {
        assert_eq!(Settings::decode([].into_iter()), None);
        assert_eq!(Settings::decode([Some(("unexpected", "row"))].into_iter()), None);
        for (io, time) in [(false, false), (true, false), (false, true), (true, true)] {
            let rows = [
                Some(("textsize", "4096")),
                io.then_some(("statistics io", "SET")),
                time.then_some(("STATISTICS TIME", "set")),
            ];
            assert_eq!(Settings::decode(rows.into_iter().flatten().map(Some)), Some(Settings { io, time }));
        }
        for bad in [None, Some(("statistics io", "unknown"))] {
            assert_eq!(Settings::decode([Some(("dateformat", "mdy")), bad].into_iter()), None);
        }
    }
}
