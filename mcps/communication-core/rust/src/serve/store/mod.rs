//! SQLite persistence shared with the existing Node communication core.

mod activity;
mod bindings;
mod boards;
mod contacts;
mod dispatch_batch;
mod events;
mod messages;
mod pending;
mod relay;
mod schema;

pub use activity::*;
pub use bindings::{identity_key, StoreIdentity};
pub use boards::*;
pub use contacts::*;
pub use dispatch_batch::*;
pub use events::*;
pub use messages::*;
pub use pending::*;
pub use relay::*;

use std::path::Path;
use std::time::Duration;

use chrono::{DateTime, SecondsFormat, Utc};
use rusqlite::{config::DbConfig, Connection, OpenFlags, OptionalExtension, Params};
use serde_json::{Map, Value};

const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
const MAX_TEXT: usize = 262_144;
const MAX_DIRECTORY_KEY: usize = 4096;
const MAX_DIRECTORY_RECORD: usize = 65_536;
const MAX_PAGE_SIZE: usize = 1000;

pub type StoreResult<T> = Result<T, StoreError>;

#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error("SQLite: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("JSON: {0}")]
    Json(#[from] serde_json::Error),
    #[error("invalid store input: {0}")]
    Invalid(&'static str),
    #[error("store conflict: {0}")]
    Conflict(&'static str),
    #[error("incompatible store schema: {0}")]
    Schema(String),
}

pub struct CoreStore {
    conn: Connection,
}

impl CoreStore {
    pub fn open(path: &Path) -> StoreResult<Self> {
        Self::open_writable(path, true)
    }

    pub fn open_existing(path: &Path) -> StoreResult<Self> {
        Self::open_writable(path, false)
    }

    fn open_writable(path: &Path, create: bool) -> StoreResult<Self> {
        let mut flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        if create {
            flags |= OpenFlags::SQLITE_OPEN_CREATE;
        }
        let mut conn = Connection::open_with_flags(path, flags)?;
        configure(&conn)?;
        schema::validate_before_initialize(&conn)?;
        let journal: String = conn.query_row("PRAGMA journal_mode=WAL", [], |row| row.get(0))?;
        if journal != "wal" {
            return Err(StoreError::Schema("could not enable WAL".into()));
        }
        schema::initialize(&mut conn)?;
        Ok(Self { conn })
    }

    pub fn open_readonly(path: &Path) -> StoreResult<Self> {
        let conn = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        Self::configured_readonly(conn)
    }

    /// Only for a closed, transaction-consistent backup that no process will modify.
    pub fn open_snapshot_readonly(path: &Path) -> StoreResult<Self> {
        if !path.is_file() {
            return Err(StoreError::Invalid("snapshot_path"));
        }
        for suffix in ["-wal", "-shm", "-journal"] {
            let mut sidecar = path.as_os_str().to_owned();
            sidecar.push(suffix);
            if Path::new(&sidecar)
                .try_exists()
                .map_err(|_| StoreError::Invalid("snapshot_path"))?
            {
                return Err(StoreError::Invalid("snapshot_has_sidecar"));
            }
        }
        let mut uri =
            url::Url::from_file_path(path).map_err(|_| StoreError::Invalid("snapshot_path"))?;
        uri.query_pairs_mut().append_pair("immutable", "1");
        let conn = Connection::open_with_flags(
            uri.as_str(),
            OpenFlags::SQLITE_OPEN_READ_ONLY
                | OpenFlags::SQLITE_OPEN_NO_MUTEX
                | OpenFlags::SQLITE_OPEN_URI,
        )?;
        Self::configured_readonly(conn)
    }

    fn configured_readonly(conn: Connection) -> StoreResult<Self> {
        configure(&conn)?;
        conn.pragma_update(None, "query_only", true)?;
        schema::validate_existing(&conn)?;
        Ok(Self { conn })
    }

    pub fn open_in_memory() -> StoreResult<Self> {
        let mut conn = Connection::open_in_memory()?;
        configure(&conn)?;
        schema::initialize(&mut conn)?;
        Ok(Self { conn })
    }

    pub fn quick_check(&self) -> StoreResult<()> {
        let mut statement = self.conn.prepare("PRAGMA quick_check")?;
        let mut rows = statement.query([])?;
        if rows
            .next()?
            .is_some_and(|row| matches!(row.get_ref(0), Ok(rusqlite::types::ValueRef::Text(b"ok"))))
            && rows.next()?.is_none()
        {
            return Ok(());
        }
        Err(StoreError::Schema(
            "SQLite quick_check did not return ok".into(),
        ))
    }

    /// The callback is synchronous; a nested call rolls back only its own savepoint.
    pub fn transaction<T>(
        &mut self,
        callback: impl FnOnce(&mut Self) -> StoreResult<T>,
    ) -> StoreResult<T> {
        let nested = !self.conn.is_autocommit();
        self.conn.execute_batch(if nested {
            "SAVEPOINT core_store_tx"
        } else {
            "BEGIN IMMEDIATE"
        })?;
        let mut guard = WriteGuard {
            store: self,
            nested,
            active: true,
        };
        let output = callback(guard.store)?;
        guard.store.conn.execute_batch(if nested {
            "RELEASE SAVEPOINT core_store_tx"
        } else {
            "COMMIT"
        })?;
        guard.active = false;
        Ok(output)
    }
}

struct WriteGuard<'store> {
    store: &'store mut CoreStore,
    nested: bool,
    active: bool,
}

impl Drop for WriteGuard<'_> {
    fn drop(&mut self) {
        if self.active && !self.store.conn.is_autocommit() {
            let _ = self.store.conn.execute_batch(if self.nested {
                "ROLLBACK TO SAVEPOINT core_store_tx; RELEASE SAVEPOINT core_store_tx"
            } else {
                "ROLLBACK"
            });
        }
    }
}

fn configure(conn: &Connection) -> StoreResult<()> {
    conn.busy_timeout(Duration::from_secs(1))?;
    conn.set_db_config(DbConfig::SQLITE_DBCONFIG_DEFENSIVE, true)?;
    conn.pragma_update(None, "foreign_keys", true)?;
    conn.pragma_update(None, "synchronous", "FULL")?;
    Ok(())
}

fn read_record(conn: &Connection, sql: &str, arguments: impl Params) -> StoreResult<Option<Value>> {
    let encoded: Option<String> = conn
        .prepare_cached(sql)?
        .query_row(arguments, |row| row.get(0))
        .optional()?;
    encoded
        .map(|raw| serde_json::from_str(&raw))
        .transpose()
        .map_err(Into::into)
}

fn object<'value>(
    value: &'value Value,
    field: &'static str,
) -> StoreResult<&'value Map<String, Value>> {
    value.as_object().ok_or(StoreError::Invalid(field))
}

fn text(value: &str, field: &'static str, max: usize) -> StoreResult<()> {
    if value
        .trim_matches(|ch: char| ch.is_whitespace() || ch == '\u{feff}')
        .is_empty()
        || value.len() > max
    {
        return Err(StoreError::Invalid(field));
    }
    Ok(())
}

fn text_field<'value>(
    value: &'value Value,
    field: &'static str,
    max: usize,
) -> StoreResult<&'value str> {
    let value = value
        .get(field)
        .and_then(Value::as_str)
        .ok_or(StoreError::Invalid(field))?;
    text(value, field, max)?;
    Ok(value)
}

fn integer(value: i64, field: &'static str, minimum: i64) -> StoreResult<i64> {
    if !(minimum..=MAX_SAFE_INTEGER).contains(&value) {
        return Err(StoreError::Invalid(field));
    }
    Ok(value)
}

fn integer_field(value: &Value, field: &'static str, minimum: i64) -> StoreResult<i64> {
    integer(
        value
            .get(field)
            .and_then(Value::as_i64)
            .ok_or(StoreError::Invalid(field))?,
        field,
        minimum,
    )
}

fn limit(value: usize, maximum: usize) -> StoreResult<i64> {
    if !(1..=maximum).contains(&value) {
        return Err(StoreError::Invalid("limit"));
    }
    Ok(value as i64)
}

fn parsed_millis(value: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|time| time.timestamp_millis())
}

fn iso_at(timestamp_ms: i64) -> StoreResult<String> {
    DateTime::from_timestamp_millis(timestamp_ms)
        .filter(|date| (0..=9999).contains(&chrono::Datelike::year(date)))
        .map(|date| date.to_rfc3339_opts(SecondsFormat::Millis, true))
        .ok_or(StoreError::Invalid("timestamp"))
}

fn normalized_iso(value: &str) -> StoreResult<String> {
    iso_at(parsed_millis(value).ok_or(StoreError::Invalid("timestamp"))?)
}

fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}
