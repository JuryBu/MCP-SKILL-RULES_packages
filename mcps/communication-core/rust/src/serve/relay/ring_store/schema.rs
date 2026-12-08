use rusqlite::{Connection, TransactionBehavior};
use std::time::Duration;

use super::RelayResult;

pub(super) fn init(connection: &mut Connection) -> RelayResult<()> {
    connection.busy_timeout(Duration::from_secs(5))?;
    connection.pragma_update(None, "journal_mode", "WAL")?;
    connection.pragma_update(None, "synchronous", "NORMAL")?;
    connection.pragma_update(None, "foreign_keys", "ON")?;
    let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    transaction.execute_batch(include_str!("schema.sql"))?;
    for (table, column, alter) in [
        (
            "envelopes",
            "logical_entity",
            "ALTER TABLE envelopes ADD COLUMN logical_entity TEXT NOT NULL DEFAULT ''",
        ),
        (
            "upload_cache_entries",
            "scope",
            "ALTER TABLE upload_cache_entries ADD COLUMN scope TEXT NOT NULL DEFAULT 'upload'",
        ),
        (
            "conversation_prefs",
            "read_until_ts_ms",
            "ALTER TABLE conversation_prefs ADD COLUMN read_until_ts_ms INTEGER NOT NULL DEFAULT 0",
        ),
        (
            "conversation_prefs",
            "read_msg_id",
            "ALTER TABLE conversation_prefs ADD COLUMN read_msg_id TEXT NOT NULL DEFAULT ''",
        ),
    ] {
        let exists: bool = transaction.query_row(
            "SELECT EXISTS (SELECT 1 FROM pragma_table_info(?1) WHERE name = ?2)",
            (table, column),
            |row| row.get(0),
        )?;
        if !exists {
            transaction.execute(alter, [])?;
        }
    }
    transaction.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_envelopes_logical_cursor
             ON envelopes (logical_entity, local_cursor_seq);
         CREATE INDEX IF NOT EXISTS idx_upload_cache_scope_lru
             ON upload_cache_entries (scope, last_used_ms ASC);",
    )?;
    transaction.commit()?;
    Ok(())
}
