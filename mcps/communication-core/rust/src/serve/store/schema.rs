//! The original JS messages, deliveries and message_events tables are the
//! minimum for a nonempty database. JS adds the later directory and reply
//! tables at open and creates feature stores lazily. Read-only opens tolerate
//! their absence without creating them or applying the two JS column migrations.
//! The local-service seed table is created only for a fresh database; there
//! is no JS migration in this store to add it to an existing one.
//! Missing named indexes are safe to read without; a writable open restores
//! them. Unknown schema objects and altered definitions fail closed.

use std::collections::BTreeMap;
use std::sync::OnceLock;

use regex::Regex;
use rusqlite::{Connection, TransactionBehavior};

use super::{StoreError, StoreResult};

const SCHEMA: &str = include_str!("schema.sql");

const OPTIONAL_TABLES: &[&str] = &[
    "board_file_ops",
    "board_file_sync_queue",
    "board_members",
    "board_notifications",
    "board_posts",
    "board_remote_outbox",
    "board_sync_state",
    "board_tombstone_sync",
    "board_tombstones",
    "boards",
    "caller_books",
    "caller_contacts",
    "caller_shared_aliases",
    "caller_shared_notes",
    "channel_bindings",
    "channel_ingress_state",
    "conversation_bindings",
    "event_deliveries",
    "event_poll_state",
    "event_records",
    "event_subscriptions",
    "message_batches",
    "relay_dispatches",
    "relay_inbound_map",
    "relay_outbox",
    "reply_overdue_alerts",
    "reply_overdue_state",
];

struct Definition {
    kind: &'static str,
    name: &'static str,
    sql: &'static str,
}

struct CatalogObject {
    kind: String,
    sql: String,
}

/// Check the writable-open plan before changing the connection's journal mode.
/// Initialization checks it again inside its write transaction.
pub(super) fn validate_before_initialize(conn: &Connection) -> StoreResult<()> {
    schema_changes(conn, true).map(|_| ())
}

pub(super) fn initialize(conn: &mut Connection) -> StoreResult<()> {
    let transaction = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    for statement in schema_changes(&transaction, true)? {
        transaction.execute_batch(statement)?;
    }
    transaction.commit()?;
    Ok(())
}

pub(super) fn validate_existing(conn: &Connection) -> StoreResult<()> {
    schema_changes(conn, false)?;
    Ok(())
}

fn definitions() -> impl Iterator<Item = Definition> {
    SCHEMA.split("\n-- ").map(|entry| {
        let entry = entry.strip_prefix("-- ").unwrap_or(entry);
        let (header, sql) = entry.split_once('\n').expect("schema object has DDL");
        let (kind, name) = header
            .trim_end()
            .split_once(": ")
            .expect("schema object has a name");
        Definition { kind, name, sql }
    })
}

fn read_catalog(conn: &Connection) -> StoreResult<BTreeMap<String, CatalogObject>> {
    let mut statement = conn.prepare(
        "SELECT name, type, sql FROM main.sqlite_schema WHERE sql IS NOT NULL ORDER BY name, type",
    )?;
    let rows = statement.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?.to_ascii_lowercase(),
            CatalogObject {
                kind: row.get(1)?,
                sql: row.get(2)?,
            },
        ))
    })?;
    let mut catalog = BTreeMap::new();
    for row in rows {
        let (name, object) = row?;
        if catalog.insert(name.clone(), object).is_some() {
            return Err(StoreError::Schema(format!(
                "conflicting schema objects named {name:?}"
            )));
        }
    }
    Ok(catalog)
}

fn schema_changes(conn: &Connection, writable: bool) -> StoreResult<Vec<&'static str>> {
    let catalog = read_catalog(conn)?;
    let definitions: Vec<_> = definitions().collect();
    if let Some(name) = catalog.keys().find(|name| {
        !name.starts_with("sqlite_")
            && !definitions
                .iter()
                .any(|definition| definition.name == name.as_str())
    }) {
        return Err(StoreError::Schema(format!(
            "unexpected schema object {name:?}"
        )));
    }

    let mut changes = Vec::new();
    for definition in definitions {
        let Some(object) = catalog.get(definition.name) else {
            if definition.name == "local_service_board_seed" && !catalog.is_empty() {
                continue;
            }
            let optional = definition.kind == "index" || OPTIONAL_TABLES.contains(&definition.name);
            if !optional && !(writable && catalog.is_empty()) {
                return Err(StoreError::Schema(format!(
                    "missing required table {:?}",
                    definition.name
                )));
            }
            if writable {
                changes.push(definition.sql);
            }
            continue;
        };
        if object.kind != definition.kind {
            return Err(StoreError::Schema(format!(
                "expected {} {:?}, found {}",
                definition.kind, definition.name, object.kind,
            )));
        }
        let expected = sql_tokens(definition.sql);
        for reference in expected.split(" references ").skip(1) {
            let parent = reference
                .split(' ')
                .next()
                .expect("foreign key has a parent");
            if !catalog
                .get(parent)
                .is_some_and(|object| object.kind == "table")
            {
                return Err(StoreError::Schema(format!(
                    "table {:?} is missing its referenced table {parent:?}",
                    definition.name,
                )));
            }
        }
        if let Some(migration) =
            check_definition(definition.name, &expected, &sql_tokens(&object.sql))?
        {
            if !writable {
                return Err(StoreError::Schema(format!(
                    "table {:?} requires the JS column migration on a writable open",
                    definition.name,
                )));
            }
            changes.push(migration);
        }
    }
    Ok(changes)
}

fn check_definition(name: &str, expected: &str, actual: &str) -> StoreResult<Option<&'static str>> {
    if expected == actual {
        return Ok(None);
    }
    match name {
        "boards" if actual == expected.replace(" , dissolved_by_key text", "") => {
            return Ok(Some("ALTER TABLE boards ADD COLUMN dissolved_by_key TEXT"));
        }
        "event_subscriptions" => {
            let old = expected.replace(" , owner_principal_id text", "");
            if actual == old {
                return Ok(Some(
                    "ALTER TABLE event_subscriptions ADD COLUMN owner_principal_id TEXT",
                ));
            }
            let js_fresh = old.replacen(
                " , alias text not null",
                " , owner_principal_id text , alias text not null",
                1,
            );
            if actual == js_fresh {
                return Ok(None);
            }
        }
        _ => {}
    }
    Err(StoreError::Schema(format!(
        "incompatible definition for {name:?}"
    )))
}

fn sql_tokens(sql: &str) -> String {
    static TOKEN: OnceLock<Regex> = OnceLock::new();
    let token = TOKEN.get_or_init(|| {
        Regex::new(r"'(?:[^']|'')*'|[A-Za-z_0-9]+|<=|>=|<>|!=|==|\|\||\S")
            .expect("static SQL token pattern")
    });
    token
        .find_iter(sql.trim().trim_end_matches(';'))
        .map(|part| {
            let part = part.as_str();
            if part.starts_with('\'') {
                part.to_owned()
            } else {
                part.to_ascii_lowercase()
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

#[cfg(test)]
mod tests {
    use super::{definitions, read_catalog, validate_before_initialize, Connection, StoreError};

    #[test]
    fn writable_preflight_plans_changes_without_applying_them() {
        let conn = Connection::open_in_memory().unwrap();
        validate_before_initialize(&conn).unwrap();
        assert!(read_catalog(&conn).unwrap().is_empty());

        for definition in definitions()
            .filter(|item| ["messages", "deliveries", "message_events"].contains(&item.name))
        {
            conn.execute_batch(definition.sql).unwrap();
        }
        validate_before_initialize(&conn).unwrap();
        assert_eq!(read_catalog(&conn).unwrap().len(), 3);

        conn.execute_batch("DROP TABLE deliveries").unwrap();
        assert!(matches!(
            validate_before_initialize(&conn),
            Err(StoreError::Schema(_))
        ));
        assert_eq!(read_catalog(&conn).unwrap().len(), 2);
    }
}
