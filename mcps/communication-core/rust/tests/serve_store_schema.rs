use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use comm_core::serve::store::{CoreStore, StoreError, StoreResult};
use rusqlite::{Connection, OpenFlags};
use uuid::Uuid;

const DDL: &str = include_str!("../src/serve/store/schema.sql");

struct Fixture {
    root: PathBuf,
    path: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!("comm-core-m1-schema-{}", Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let path = root.join("core.sqlite");
        Self { root, path }
    }

    fn apply(&self, sql: &str) {
        Connection::open(&self.path)
            .unwrap()
            .execute_batch(sql)
            .unwrap();
    }

    fn read(&self) -> Connection {
        Connection::open_with_flags(&self.path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        for name in [
            "core.sqlite",
            "core.sqlite-journal",
            "core.sqlite-wal",
            "core.sqlite-shm",
        ] {
            let _ = fs::remove_file(self.root.join(name));
        }
        let _ = fs::remove_dir(&self.root);
    }
}

fn count(conn: &Connection, filter: &str) -> i64 {
    conn.query_row(
        &format!("SELECT count(*) FROM main.sqlite_schema WHERE {filter}"),
        [],
        |row| row.get(0),
    )
    .unwrap()
}

fn table_root_page(conn: &Connection, table: &str) -> i64 {
    conn.query_row(
        "SELECT rootpage FROM main.sqlite_schema WHERE type='table' AND name=?1",
        [table],
        |row| row.get(0),
    )
    .unwrap()
}

fn schema_error(result: StoreResult<CoreStore>, expected: &str) {
    match result {
        Err(StoreError::Schema(detail)) => assert!(detail.contains(expected), "{detail}"),
        Err(error) => panic!("expected a schema error for {expected:?}, got {error:?}"),
        Ok(_) => panic!("unexpectedly accepted {expected:?}"),
    }
}

fn legacy_ddl() -> String {
    DDL.replace("\r\n", "\n")
        .replace(",\n  dissolved_by_key TEXT", "")
        .replace(", owner_principal_id TEXT", "")
}

#[test]
fn fresh_store_has_plan_objects_and_sql_guards() {
    let fixture = Fixture::new();
    drop(CoreStore::open_in_memory().unwrap());
    drop(CoreStore::open(&fixture.path).unwrap());
    drop(CoreStore::open_readonly(&fixture.path).unwrap());

    let conn = fixture.read();
    assert_eq!(
        count(&conn, "type='table' AND name NOT GLOB 'sqlite_*'"),
        31
    );
    assert_eq!(count(&conn, "type='table' AND name='sqlite_sequence'"), 1);
    assert_eq!(count(&conn, "type='index' AND sql IS NOT NULL"), 23);
    assert_eq!(count(&conn, "type='index' AND name='idx_board_file_ops_pending' AND sql LIKE '%WHERE status = ''pending''%'"), 1);
    drop(conn);

    let conn = Connection::open(&fixture.path).unwrap();
    conn.pragma_update(None, "foreign_keys", "ON").unwrap();
    let result = conn.execute(
        r#"INSERT INTO channel_ingress_state VALUES ('window', '{"window_key":"other"}')"#,
        [],
    );
    assert!(
        matches!(result, Err(rusqlite::Error::SqliteFailure(error, _)) if error.extended_code == rusqlite::ffi::SQLITE_CONSTRAINT_CHECK)
    );
    let result = conn.execute(
        "INSERT INTO deliveries VALUES ('delivery', 'missing', 'target', 'pending', 'now', '{}')",
        [],
    );
    assert!(
        matches!(result, Err(rusqlite::Error::SqliteFailure(error, _)) if error.extended_code == rusqlite::ffi::SQLITE_CONSTRAINT_FOREIGNKEY)
    );
}

#[test]
fn readonly_accepts_current_js_column_order_with_31_tables() {
    let fixture = Fixture::new();
    let js_ddl = DDL.replace(", owner_principal_id TEXT", "").replace(
        "owner_json TEXT NOT NULL CHECK (json_valid(owner_json)),",
        "owner_json TEXT NOT NULL CHECK (json_valid(owner_json)), owner_principal_id TEXT,",
    );
    fixture.apply(&js_ddl);
    fixture.apply("DROP TABLE local_service_board_seed;");
    let original = fs::read(&fixture.path).unwrap();

    drop(CoreStore::open_readonly(&fixture.path).unwrap());
    assert_eq!(fs::read(&fixture.path).unwrap(), original);
    assert_eq!(fs::read_dir(&fixture.root).unwrap().count(), 1);
    drop(CoreStore::open(&fixture.path).unwrap());
    let conn = fixture.read();
    assert_eq!(count(&conn, "type='table'"), 31);
    assert_eq!(count(&conn, "name='sqlite_sequence'"), 1);
    assert_eq!(count(&conn, "name='local_service_board_seed'"), 0);
}

#[test]
#[ignore = "requires the installed Node version with node:sqlite"]
fn readonly_accepts_database_created_by_js_stores() {
    let fixture = Fixture::new();
    let workspace = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let output = Command::new("node")
        .current_dir(workspace)
        .args(["--input-type=module", "-e", JS_CREATE_CURRENT])
        .arg(&fixture.path)
        .output()
        .expect("run the existing JS stores");
    assert!(
        output.status.success(),
        "JS fixture setup failed: {}",
        String::from_utf8_lossy(&output.stderr),
    );

    let before = fs::read(&fixture.path).unwrap();
    drop(CoreStore::open_readonly(&fixture.path).unwrap());
    assert_eq!(fs::read(&fixture.path).unwrap(), before);
    let conn = fixture.read();
    assert_eq!(count(&conn, "type='table'"), 31);
    assert_eq!(count(&conn, "name='sqlite_sequence'"), 1);
    assert_eq!(count(&conn, "name='local_service_board_seed'"), 0);
}

const JS_CREATE_CURRENT: &str = r#"
import { dirname } from "node:path";
import { MessageStore } from "./src/store.mjs";
import { BoardStore } from "./src/board-store.mjs";
import { EventStore } from "./src/event-store.mjs";

const filePath = process.argv[1];
const store = new MessageStore({ filePath });
try {
    store.openAddressBook({ machineId: "schema-fixture" });
    store.openBoardStore(options => new BoardStore(options), { privateRoot: dirname(filePath) });
    store.openEventStore(options => new EventStore(options), {});
    store.openMessageBatches();
    store.openRelayDispatches();
    store.openRelayAcknowledgements();
} finally {
    store.close();
}
"#;

#[test]
fn read_only_leaves_lazy_tables_absent_and_writable_open_adds_js_tables() {
    let fixture = Fixture::new();
    fixture.apply(DDL);
    fixture.apply(
        "DROP TABLE caller_contacts; DROP TABLE caller_shared_aliases; DROP TABLE caller_shared_notes;
         DROP TABLE caller_books; DROP TABLE relay_outbox; DROP TABLE relay_inbound_map;
         DROP TABLE relay_dispatches; DROP TABLE message_batches; DROP INDEX deliveries_target_created;",
    );
    let before = fs::read(&fixture.path).unwrap();
    drop(CoreStore::open_readonly(&fixture.path).unwrap());
    assert_eq!(fs::read(&fixture.path).unwrap(), before);
    assert_eq!(
        count(
            &fixture.read(),
            "name IN ('caller_books', 'relay_outbox', 'deliveries_target_created')"
        ),
        0
    );

    drop(CoreStore::open(&fixture.path).unwrap());
    let conn = fixture.read();
    assert_eq!(
        count(&conn, "type='table' AND name NOT GLOB 'sqlite_*'"),
        31
    );
    assert_eq!(
        count(
            &conn,
            "name IN ('caller_books', 'relay_outbox', 'deliveries_target_created')"
        ),
        3
    );
}

#[test]
fn writable_open_applies_only_js_column_additions_preserving_rows() {
    let fixture = Fixture::new();
    fixture.apply(&legacy_ddl());
    fixture.apply(
        "INSERT INTO boards (board_id, host_machine_id, title, status, settings_json, creator_key, created_at, last_active_at)
         VALUES ('board', 'machine', 'original title', 'active', '{}', 'creator', 'created', 'active');
         INSERT INTO event_subscriptions (
           subscription_id, owner_key, owner_json, alias, alias_key, provider,
           source_json, source_key, match_json, targets_json, created_at, updated_at
         ) VALUES ('sub', 'owner', '{}', 'alias', 'alias', 'timer', '{}', 'original source', '{}', '[]', 'created', 'updated');",
    );
    let conn = fixture.read();
    let board_page = table_root_page(&conn, "boards");
    let subscription_page = table_root_page(&conn, "event_subscriptions");
    drop(conn);
    let before = fs::read(&fixture.path).unwrap();

    schema_error(
        CoreStore::open_readonly(&fixture.path),
        "requires the JS column migration",
    );
    assert_eq!(fs::read(&fixture.path).unwrap(), before);
    drop(CoreStore::open(&fixture.path).unwrap());
    drop(CoreStore::open_readonly(&fixture.path).unwrap());

    let conn = fixture.read();
    assert_eq!(table_root_page(&conn, "boards"), board_page);
    assert_eq!(
        table_root_page(&conn, "event_subscriptions"),
        subscription_page
    );
    let board = conn
        .query_row(
            "SELECT title, dissolved_by_key FROM boards WHERE board_id='board'",
            [],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
        )
        .unwrap();
    let subscription = conn.query_row(
        "SELECT source_key, owner_principal_id FROM event_subscriptions WHERE subscription_id='sub'",
        [],
        |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
    ).unwrap();
    assert_eq!(board, ("original title".into(), None));
    assert_eq!(subscription, ("original source".into(), None));
}

#[test]
fn incompatible_check_constraint_leaves_pending_changes_unapplied() {
    let fixture = Fixture::new();
    let incompatible = legacy_ddl().replace(
        "record_json TEXT NOT NULL CHECK (json_valid(record_json)),\n          UNIQUE (source_key, dedupe_key)",
        "record_json TEXT NOT NULL,\n          UNIQUE (source_key, dedupe_key)",
    );
    fixture.apply(&incompatible);
    fixture.apply(
        "DROP INDEX deliveries_target_created; INSERT INTO messages VALUES ('stored', 'source', 'target', 'dedupe', 'hash', 'not json');",
    );
    let before = fs::read(&fixture.path).unwrap();
    schema_error(
        CoreStore::open(&fixture.path),
        "incompatible definition for \"messages\"",
    );
    assert_eq!(fs::read(&fixture.path).unwrap(), before);
    let conn = fixture.read();
    assert_eq!(count(&conn, "name='deliveries_target_created'"), 0);
    assert_eq!(
        count(&conn, "name='boards' AND sql LIKE '%dissolved_by_key%'"),
        0
    );
    assert_eq!(
        count(
            &conn,
            "name='event_subscriptions' AND sql LIKE '%owner_principal_id%'"
        ),
        0
    );
}

const JS_DIRECTORY_LEGACY_DDL: &str = r#"
CREATE TABLE messages (
  message_id TEXT PRIMARY KEY NOT NULL,
  source_key TEXT NOT NULL,
  target_key TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  record_json TEXT NOT NULL CHECK (json_valid(record_json)),
  UNIQUE (source_key, dedupe_key)
) STRICT;
CREATE INDEX messages_target ON messages (target_key);
CREATE TABLE deliveries (
  delivery_id TEXT PRIMARY KEY NOT NULL,
  message_id TEXT NOT NULL UNIQUE REFERENCES messages (message_id),
  target_key TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  record_json TEXT NOT NULL CHECK (json_valid(record_json))
) STRICT;
CREATE INDEX deliveries_status_id ON deliveries (status, delivery_id);
CREATE TABLE message_events (
  message_id TEXT NOT NULL REFERENCES messages (message_id),
  sequence INTEGER NOT NULL CHECK (sequence BETWEEN 1 AND 9007199254740991),
  kind TEXT NOT NULL,
  data_json TEXT NOT NULL CHECK (json_valid(data_json)),
  created_at TEXT NOT NULL,
  PRIMARY KEY (message_id, sequence)
) STRICT;
"#;

#[test]
fn upgrades_actual_js_directory_legacy_schema_without_rewriting_data() {
    let fixture = Fixture::new();
    fixture.apply(JS_DIRECTORY_LEGACY_DDL);
    fixture.apply(
        r#"INSERT INTO messages VALUES ('legacy-message','source','target','dedupe','hash','{"legacy":true}');
           INSERT INTO deliveries VALUES ('legacy-delivery','legacy-message','target','accepted','created','{"attempt_count":1}');
           INSERT INTO message_events VALUES ('legacy-message',1,'legacy-event','{"original":true}','created');"#,
    );
    let old_catalog = {
        let conn = fixture.read();
        let mut statement = conn
            .prepare("SELECT name, rootpage, sql FROM main.sqlite_schema WHERE sql IS NOT NULL")
            .unwrap();
        let rows = statement
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })
            .unwrap();
        rows.collect::<rusqlite::Result<Vec<_>>>().unwrap()
    };
    assert_eq!(old_catalog.len(), 5);
    assert_eq!(count(&fixture.read(), "type='table'"), 3);
    let before = fs::read(&fixture.path).unwrap();
    drop(CoreStore::open_readonly(&fixture.path).unwrap());
    assert_eq!(fs::read(&fixture.path).unwrap(), before);

    drop(CoreStore::open(&fixture.path).unwrap());
    drop(CoreStore::open_readonly(&fixture.path).unwrap());
    let conn = fixture.read();
    for (name, root, sql) in old_catalog {
        let retained = conn
            .query_row(
                "SELECT rootpage, sql FROM main.sqlite_schema WHERE name=?1",
                [&name],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)),
            )
            .unwrap();
        assert_eq!(retained, (root, sql), "{name}");
    }
    let records = conn
        .query_row(
            "SELECT messages.record_json, deliveries.record_json, message_events.data_json
             FROM messages JOIN deliveries USING(message_id) JOIN message_events USING(message_id)
             WHERE messages.message_id='legacy-message'",
            [],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            },
        )
        .unwrap();
    assert_eq!(
        records,
        (
            r#"{"legacy":true}"#.into(),
            r#"{"attempt_count":1}"#.into(),
            r#"{"original":true}"#.into()
        ),
    );
    assert_eq!(count(&conn, "type='table'"), 31);
    assert_eq!(
        count(
            &conn,
            "name IN ('conversation_bindings', 'channel_bindings', 'channel_ingress_state', 'reply_overdue_alerts', 'reply_overdue_state')"
        ),
        5
    );
}

#[test]
fn incomplete_base_is_not_treated_as_fresh() {
    let fixture = Fixture::new();
    fixture.apply("CREATE TABLE reply_overdue_state (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL) STRICT;");
    let before = fs::read(&fixture.path).unwrap();
    schema_error(
        CoreStore::open_readonly(&fixture.path),
        "missing required table",
    );
    schema_error(CoreStore::open(&fixture.path), "missing required table");
    assert_eq!(fs::read(&fixture.path).unwrap(), before);
}

#[test]
fn present_optional_child_requires_its_parent() {
    let fixture = Fixture::new();
    fixture.apply(DDL);
    fixture.apply("PRAGMA foreign_keys=OFF; DROP TABLE caller_books;");
    let before = fs::read(&fixture.path).unwrap();
    schema_error(
        CoreStore::open_readonly(&fixture.path),
        "referenced table \"caller_books\"",
    );
    schema_error(
        CoreStore::open(&fixture.path),
        "referenced table \"caller_books\"",
    );
    assert_eq!(fs::read(&fixture.path).unwrap(), before);
}
