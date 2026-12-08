use std::{
    env, fs,
    io::Read,
    path::{Path, PathBuf},
    process::Command,
};

use comm_core::serve::store::{
    identity_key, ActivityScope, ActivityWindow, BoardCreate, BoardIdentity, BoardPostAppend,
    BoardPostDraft, BoardSettings, ContactAlias, ContactCatalog, CoreStore,
    EventSubscriptionCreate, ProcessingAck, RelayAckRoute, SaveContact, StoreIdentity, WaitFor,
};
use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const START: &str = "2026-12-08T00:00:00.000Z";
const LATER: &str = "2026-12-08T00:12:00.000Z";
const NOW_MS: i64 = 1_796_688_000_000;
const FIXTURE_HOST: &str = "p15-m1-fixture";
const NODE_STORE: &str = r#"
import assert from "node:assert/strict";
import { MessageStore } from "./src/store.mjs";
import { BoardStore } from "./src/board-store.mjs";
import { EventStore } from "./src/event-store.mjs";
import { digest, encodeCursor, identityKey } from "./src/contracts.mjs";

const [verb, dbPath, privateRoot] = process.argv.slice(1);
const start = "2026-12-08T00:00:00.000Z";
const machine = "p15-m1-fixture";
const owner = { machine_id: machine, host:"codex", surface:"desktop", conversation_id:"owner" };
const peer = { ...owner, host:"antigravity", conversation_id:"peer" };
const principal = { identity:owner, address_book_identity_bound:true };
const sec = Date.parse(start);
const store = new MessageStore({filePath:dbPath});
try {
  const books = store.openAddressBook({machineId:machine, now: () => start});
  const boards = store.openBoardStore(options => new BoardStore(options), {privateRoot, now:() => sec});
  const events = store.openEventStore(options => new EventStore(options), {now:() => sec});
  if (verb === "write-from-node") {
    const [messageId, deliveryId] = ["m1-node-message", "m1-node-delivery"];
    store.transaction(() => {
      store.putBinding({...peer, binding_id:"m1-node-binding", binding_generation:1, adapter_id:"fixture-adapter"}, {expectedGeneration:0});
      store.insertMessage({ message_id:messageId, source_key:identityKey(owner), target_key:identityKey(peer),
        dedupe_key:"m1-node-key", payload_hash:"node-fingerprint", principal_id:"fixture",
        delivery_status:"unknown", created_at:start, envelope:{ caller:owner,
          target:{...peer, binding_generation:1}, origin:{kind:"agent_message"}, reply_required:true, text:"Node写入，Rust读取" } });
      store.insertDelivery({ delivery_id:deliveryId, message_id:messageId,
        target_key:identityKey(peer), status:"unknown", created_at:start, updated_at:start,
        target_snapshot:{...peer, binding_generation:1} });
      store.appendEvent(messageId, "message_created", {delivery_id:deliveryId});
    });
    books.saveAddress(principal, {alias:"Node搭档", target:peer, note:"跨语言保留"});
    boards.createBoard({board_id:"b-m1-node", host_machine_id:machine, title:"Node板", creator:owner});
    boards.appendPost({boardId:"b-m1-node", author:owner, body:"Node帖", originClientPostId:"node-post"});
    const sub = events.createSubscription({owner, alias:"Node计时", provider:"timer",
      source:{kind:"interval", interval_ms:60000}, sourceKey:"m1-node-timer",
      deliveryPolicy:"when_idle", targets:[{kind:"conversation", identity:owner}],
      ownerPrincipalId:"m1-node-auth"});
    process.stdout.write(JSON.stringify({ id:sub.subscription_id, cursor:encodeCursor(messageId, 1) }));
  } else if (verb === "read-from-rust") {
    const message = store.getMessage("m1-node-message");
    const delivery = store.getDeliveryForMessage("m1-node-message");
    const rustMessage = store.getMessage("m1-rust-message");
    const roster = books.saveAddress(principal, {alias:"Rust搭档", target:peer});
    const board = boards.getBoard("b-m1-rust");
    boards.appendPost({boardId:"b-m1-rust", author:owner, body:"Rust帖", originClientPostId:"rust-post"});
    const posts = boards.readPosts({boardId:"b-m1-rust", afterSeq:0});
    const subscriptions = events.getSubscription(identityKey(owner), "Rust计时");
    const acknowledgements = store.openRelayAcknowledgements();
    acknowledgements.bindInbound({ local_message_id:"m1-node-message", origin_relay_id:"m1-node-relay",
        origin_message_id:"m1-node-original", from_machine:machine, reply_relay_key:"m1-fixture",
        reply_group_id:"m1-test-group", reply_route_generation:1, target_key:identityKey(peer) });
    const ackId = digest({localMessageId:"m1-node-message", ackSeq:1, origin:"m1-node-relay"});
    const ack = acknowledgements.read(ackId);
    assert.equal(message.processing, "done");
    assert.equal(delivery.status, "accepted");
    assert.equal(rustMessage.envelope.text, "Rust写入，Node读取");
    assert.equal(store.getBinding("m1-rust-binding").binding_generation, 1);
    assert.equal(roster.note, "保留 UTF-8");
    assert.equal(roster.target.conversation_id, "peer");
    assert.equal(board.board_seq, 1);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].body, "Rust帖");
    assert.equal(subscriptions.ttl_ms, null);
    assert.equal(subscriptions.owner_principal_id, "m1-rust-auth");
    assert.equal(ack.state, "prepared");
    assert.equal(ack.processing, "done");
    process.stdout.write(JSON.stringify({
      events:store.eventsAfter("m1-node-message", 1),
      activity:store.summarizeConsumptionActivity({
        targetKey:identityKey(peer), nowMs:Date.parse("2026-12-08T00:12:00.000Z"),
      }),
      cursor:encodeCursor("m1-node-message", store.lastSequence("m1-node-message")),
    }));
  } else {
    throw new Error("test verb not supported");
  }
} finally {
  store.close();
}
"#;

#[test]
fn node_and_rust_exchange_messages_bindings_contacts_board_posts_and_events_in_both_directions() {
    let fixture = Fixture::new(&env::temp_dir());
    let sqlite = fixture.root.join("core.sqlite");
    let store = CoreStore::open(&sqlite).expect("fresh Rust schema");
    store.quick_check().unwrap();
    let schema = schema_objects(&inspect(&sqlite, false));
    assert_eq!(schema.len(), 55);
    drop(store);
    exchange(&sqlite, &fixture.root, &schema);
}

#[test]
#[ignore = "requires authorized, prechecked cold snapshot bytes and hash"]
fn captured_snapshot_opens_immutable_and_round_trips_on_a_separate_copy() {
    let source = PathBuf::from(env::var_os("COMM_CORE_M1_SNAPSHOT").expect("snapshot path"));
    let expected_hash = env::var("COMM_CORE_M1_SNAPSHOT_SHA256").expect("snapshot SHA-256");
    let expected_message_count: i64 = env::var("COMM_CORE_M1_SNAPSHOT_MESSAGES")
        .expect("source message count")
        .parse()
        .expect("integer message count");
    assert_hash(&source, &expected_hash);
    let readonly =
        CoreStore::open_snapshot_readonly(&source).expect("open immutable captured snapshot");
    readonly.quick_check().unwrap();
    let verification = inspect(&source, true);
    assert_eq!(table_count(&verification), 31);
    assert_eq!(message_count(&verification), expected_message_count);
    let sample_id: String = verification
        .query_row(
            "SELECT message_id FROM messages ORDER BY message_id LIMIT 1",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(readonly.get_message(&sample_id).unwrap().is_some());
    assert!(matches!(readonly.insert_message(&json!({
        "message_id":"no-write", "source_key":"test", "target_key":"test",
        "dedupe_key":"no-write", "payload_hash":"no-write", "delivery_status":"prepared",
        "created_at":START,"envelope":{},
    })), Err(comm_core::serve::store::StoreError::Sqlite(rusqlite::Error::SqliteFailure(sqlite, _)))
        if sqlite.code == rusqlite::ErrorCode::ReadOnly));
    let schema = schema_objects(&verification);
    assert_eq!(schema.len(), 55);
    drop(readonly);
    drop(verification);
    let fixture = Fixture::new(source.parent().expect("snapshot folder"));
    let sqlite = fixture.root.join("core.sqlite");
    fs::copy(&source, &sqlite).expect("copy into this test's own directory");
    assert_hash(&sqlite, &expected_hash);
    let writable = CoreStore::open_existing(&sqlite).expect("open separate writable database");
    let verification = inspect(&sqlite, false);
    assert!(
        schema_objects(&verification) == schema,
        "opening with Rust changed the schema"
    );
    assert_eq!(message_count(&verification), expected_message_count);
    drop(verification);
    drop(writable);
    exchange(&sqlite, &fixture.root, &schema);
    let result = CoreStore::open_readonly(&sqlite).unwrap();
    let verification = inspect(&sqlite, false);
    assert_eq!(message_count(&verification), expected_message_count + 2);
    assert_eq!(table_count(&verification), 31);
    drop(verification);
    result.quick_check().unwrap();
    drop(result);
    assert_hash(&source, &expected_hash);
    for extension in ["-wal", "-shm", "-journal"] {
        let mut sidecar = source.as_os_str().to_os_string();
        sidecar.push(extension);
        assert!(
            !Path::new(&sidecar).exists(),
            "immutable read created a sidecar"
        );
    }
    println!("captured snapshot unchanged; 31 business tables, 55 DDL objects; {expected_message_count} original messages; both writers, 5 domains, SQLite quick_check=ok");
}

fn exchange(sqlite: &Path, private: &Path, schema: &[(String, String, String)]) {
    let node = run_node("write-from-node", sqlite, private);
    let owner = identity("codex", "owner");
    let peer = identity("antigravity", "peer");
    let owner_key = identity_key(&owner).unwrap();
    let peer_key = identity_key(&peer).unwrap();
    let mut store = CoreStore::open_existing(sqlite).expect("reopen Node database");
    assert!(
        schema_objects(&inspect(sqlite, false)) == schema,
        "Node or Rust rewrote schema objects"
    );
    let saved = store.get_message("m1-node-message").unwrap().unwrap();
    assert_eq!(saved["envelope"]["text"], "Node写入，Rust读取");
    assert_eq!(
        store.get_binding("m1-node-binding").unwrap().unwrap()["binding_generation"],
        1
    );
    let catalog = ContactCatalog::new(Vec::new(), Vec::new()).unwrap();
    assert_eq!(
        store
            .resolve_contact(&owner, &catalog, "node搭档")
            .unwrap()
            .unwrap()
            .note,
        "跨语言保留"
    );
    assert_eq!(
        store.read_board_posts("b-m1-node", 0, 5, None).unwrap()[0].body,
        "Node帖"
    );
    let sub = store
        .get_event_subscription(&owner_key, node["id"].as_str().unwrap())
        .unwrap()
        .unwrap();
    assert_eq!(sub.ttl_ms, None);
    assert_eq!(sub.owner_principal_id.as_deref(), Some("m1-node-auth"));

    store
        .bind_relay_inbound(&RelayAckRoute {
            local_message_id: "m1-node-message".into(),
            origin_relay_id: "m1-node-relay".into(),
            origin_message_id: "m1-node-original".into(),
            from_machine: FIXTURE_HOST.into(),
            reply_relay_key: "m1-fixture".into(),
            reply_group_id: "m1-test-group".into(),
            reply_route_generation: 1,
            target_key: peer_key.clone(),
        })
        .unwrap();
    let receipt = store
        .ack_processing(ProcessingAck {
            message_id: "m1-node-message",
            recipient_key: &peer_key,
            delivery_id: Some("m1-node-delivery"),
            binding_generation: Some(1),
            processing: "done",
            note: Some("已核对"),
            model_observed_on_ack: true,
        })
        .unwrap();
    assert!(!receipt.duplicate);
    let page = store
        .message_event_page(
            "m1-node-message",
            node["cursor"].as_str(),
            WaitFor::Processing,
            10,
        )
        .unwrap();
    assert!(page.matched);
    assert!(store
        .message_event_page(
            "m1-node-message",
            node["cursor"].as_str(),
            WaitFor::Reply,
            10
        )
        .is_ok());

    let message = json!({"message_id":"m1-rust-message", "source_key":owner_key, "target_key":peer_key,
        "dedupe_key":"m1-rust-key", "payload_hash":"rust-fingerprint", "principal_id":"fixture",
        "delivery_status":"accepted", "created_at":START, "envelope":{"caller":owner,
        "target":peer,"origin":{"kind":"agent_message"},"reply_required":true,"text":"Rust写入，Node读取"}});
    let delivery = json!({"delivery_id":"m1-rust-delivery","message_id":"m1-rust-message",
        "target_key":peer_key, "status":"accepted","created_at":START,"updated_at":START});
    store.stage_message(&message, &delivery).unwrap();
    let mut binding = serde_json::to_value(identity("codex", "binding")).unwrap();
    binding["binding_id"] = json!("m1-rust-binding");
    binding["binding_generation"] = json!(1);
    store.put_binding(&binding, 0).unwrap();
    let alias = ContactAlias::from_normalized("Rust搭档", "rust搭档").unwrap();
    store
        .save_contact(
            &owner,
            &catalog,
            SaveContact {
                alias: &alias,
                target: &peer,
                note: Some("保留 UTF-8"),
            },
            START,
        )
        .unwrap();
    let board_creator: BoardIdentity =
        serde_json::from_value(serde_json::to_value(&owner).unwrap()).unwrap();
    store
        .create_board(BoardCreate {
            board_id: "b-m1-rust",
            host_machine_id: FIXTURE_HOST,
            title: "Rust板",
            settings: BoardSettings::default(),
            creator: &board_creator,
            now_iso: START,
        })
        .unwrap();
    store
        .append_board_post(BoardPostAppend {
            board_id: "b-m1-rust",
            host_machine_id: FIXTURE_HOST,
            post: BoardPostDraft {
                author: &board_creator,
                body: "Rust帖",
                mentions: &[],
                files: &[],
                created_at: START,
                origin_client_post_id: "rust-post",
            },
        })
        .unwrap();
    let event: EventSubscriptionCreate = serde_json::from_value(json!({
        "owner": owner, "owner_principal_id":"m1-rust-auth", "alias":"Rust计时", "provider":"timer",
        "source":{"kind":"interval","interval_ms":60_000}, "source_key":"m1-rust-timer",
        "targets":[{"kind":"conversation","identity":owner}], "delivery_policy":"when_idle",
    }))
    .unwrap();
    store.create_event_subscription(event, NOW_MS).unwrap();
    let later = chrono::DateTime::parse_from_rfc3339(LATER)
        .unwrap()
        .timestamp_millis();
    let counts = store
        .summarize_consumption_activity(
            ActivityScope::Conversation(&peer_key),
            ActivityWindow::at(later),
        )
        .unwrap();
    assert_eq!(counts.stalled_reply_required_count, 1);
    store.quick_check().unwrap();
    drop(store);
    let from_node = run_node("read-from-rust", sqlite, private);
    assert_eq!(
        from_node["events"],
        serde_json::to_value(page.events).unwrap()
    );
    assert_eq!(from_node["cursor"], page.next_cursor);
    assert_eq!(from_node["activity"], serde_json::to_value(counts).unwrap());
    let reopened = CoreStore::open_readonly(sqlite).unwrap();
    assert!(
        schema_objects(&inspect(sqlite, false)) == schema,
        "the other runtime changed schema objects"
    );
    reopened.quick_check().unwrap();
}

fn identity(host: &str, conversation_id: &str) -> StoreIdentity {
    StoreIdentity {
        machine_id: FIXTURE_HOST.into(),
        host: host.into(),
        surface: "desktop".into(),
        conversation_id: conversation_id.into(),
    }
}

fn run_node(verb: &str, sqlite: &Path, private: &Path) -> Value {
    let project = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("Node source folder");
    let output = Command::new("node")
        .current_dir(project)
        .env_remove("NODE_OPTIONS")
        .arg("--no-warnings")
        .arg("--input-type=module")
        .arg("-e")
        .arg(NODE_STORE)
        .arg(verb)
        .arg(sqlite)
        .arg(private)
        .output()
        .expect("Node 24 test fixture");
    assert!(
        output.status.success(),
        "Node fixture {verb} failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).expect("Node fixture JSON")
}

fn inspect(path: &Path, immutable: bool) -> Connection {
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    if immutable {
        let mut uri = url::Url::from_file_path(path).unwrap();
        uri.query_pairs_mut().append_pair("immutable", "1");
        Connection::open_with_flags(uri.as_str(), flags | OpenFlags::SQLITE_OPEN_URI).unwrap()
    } else {
        Connection::open_with_flags(path, flags).unwrap()
    }
}

fn schema_objects(conn: &Connection) -> Vec<(String, String, String)> {
    let mut query = conn
        .prepare("SELECT type,name,sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type,name")
        .unwrap();
    let rows = query
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
        .unwrap();
    rows.collect::<rusqlite::Result<_>>().unwrap()
}

fn table_count(conn: &Connection) -> i64 {
    conn.query_row(
        "SELECT count(*) FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'",
        [],
        |row| row.get(0),
    )
    .unwrap()
}

fn message_count(conn: &Connection) -> i64 {
    conn.query_row("SELECT count(*) FROM messages", [], |row| row.get(0))
        .unwrap()
}

fn assert_hash(path: &Path, expected: &str) {
    let mut file = fs::File::open(path).expect("path accessible");
    let mut hash = Sha256::new();
    let mut buffer = [0_u8; 32_768];
    loop {
        let bytes = file.read(&mut buffer).unwrap();
        if bytes == 0 {
            break;
        }
        hash.update(&buffer[..bytes]);
    }
    assert!(
        hex::encode(hash.finalize()) == expected,
        "snapshot disagrees with authorized fingerprint"
    );
}

struct Fixture {
    parent: PathBuf,
    root: PathBuf,
}

impl Fixture {
    fn new(parent: &Path) -> Self {
        let parent = parent.canonicalize().expect("fixture parent");
        let root = parent.join(format!("comm-core-m1-parity-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).expect("create unique test fixture");
        Self { parent, root }
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        if self
            .root
            .canonicalize()
            .is_ok_and(|resolved| resolved == self.root && resolved.parent() == Some(&self.parent))
        {
            fs::remove_dir_all(&self.root).expect("remove this test's own fixture");
        }
    }
}
